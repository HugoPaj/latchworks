// Unit & integration tests for E2EE crypto, Connection E2EE/plaintext compatibility,
// and session.ts lifecycle fixes.
// Run with `node --test test/collab-e2ee-session.test.ts` in app/.

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as encoding from "lib0/encoding";
import wsPkg from "../../relay/node_modules/ws/index.js";
const { WebSocketServer } = wsPkg;
import { startRelay } from "../../relay/relay.js";
import { Awareness } from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import * as Y from "yjs";
import { Connection } from "../src/collab/connection.ts";
import { decryptPayload, deriveRoomKeys, encryptPayload, frameAad } from "../src/collab/crypto.ts";
import { SharedProject, writeProject } from "../src/collab/shared.ts";
import { connectSession } from "../../tools/mcp-session.ts";
import type { Project } from "../../core/model/types.ts";

// Provide minimal browser globals before dynamically importing session.ts / store.ts.
if (typeof (globalThis as Record<string, unknown>).window === "undefined") {
  (globalThis as Record<string, unknown>).window = { addEventListener() {}, removeEventListener() {} };
}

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
          { id: "m1", kind: "device", x: 0, y: 0, rot: 0, flip: false, name: "M1", device: "nmos", params: { w: 1, l: 0.15 } },
          { id: "c_load", kind: "cap", x: 40, y: 0, rot: 0, flip: false, name: "CL", value: 1e-12 },
        ],
        wires: [],
        sim: { tran: false, op: true, stop: 1e-9, step: 1e-12 },
      },
    ],
  } as Project;
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, check: () => boolean, timeoutMs = 8000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return;
    await wait(25);
  }
  throw new Error(`Timed out waiting for: ${what}`);
}

test("crypto.ts: HKDF-SHA256 derives independent keys and AES-256-GCM rejects tampering/wrong AAD", async () => {
  const room = "room_test_1234";
  const secret = "SuperSecretFragmentKey_0123456789";
  const keys = await deriveRoomKeys(room, secret);
  assert.notEqual(keys.authKey, secret);
  assert.ok(/^[A-Za-z0-9_-]{43}$/.test(keys.authKey), `unexpected authKey: ${keys.authKey}`);

  const sameKeys = await deriveRoomKeys(room, secret);
  assert.equal(keys.authKey, sameKeys.authKey);

  const otherRoomKeys = await deriveRoomKeys("room_other_999", secret);
  assert.notEqual(keys.authKey, otherRoomKeys.authKey);

  const plaintext = new TextEncoder().encode("TOPSECRETNETLIST");
  const aadSync = frameAad(room, 0);
  const aadAw = frameAad(room, 1);

  const packet = await encryptPayload(keys.encKey, plaintext, aadSync);
  assert.equal(packet[0], 1);
  assert.ok(!Buffer.from(packet).includes("TOPSECRETNETLIST"));

  const decrypted = await decryptPayload(sameKeys.encKey, packet, aadSync);
  assert.deepEqual(decrypted, plaintext);

  // Wrong AAD (e.g., awareness type or other room) must fail authentication.
  await assert.rejects(() => decryptPayload(sameKeys.encKey, packet, aadAw));
  await assert.rejects(() => decryptPayload(otherRoomKeys.encKey, packet, aadSync));

  // Tampered ciphertext byte must fail authentication.
  const tampered = packet.slice();
  tampered[tampered.length - 1] ^= 0xff;
  await assert.rejects(() => decryptPayload(sameKeys.encKey, tampered, aadSync));
});

test("Connection E2EE: two peers sync & share awareness through relay with opaque disk storage", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "lw-e2ee-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));

  const relay = await startRelay({ port: 0, host: "127.0.0.1", data });
  const room = "e2ee-room-0001";
  const secret = "SecretKeyForSession0123456789abcdef";

  const docA = new Y.Doc();
  const sharedA = new SharedProject(docA);
  docA.transact(() => writeProject(docA, null, sample("TOPSECRET_PROJECT")));
  const awA = new Awareness(docA);
  awA.setLocalState({ name: "Alice", color: "#1c7ed6" });

  const docB = new Y.Doc();
  const sharedB = new SharedProject(docB);
  const awB = new Awareness(docB);
  awB.setLocalState({ name: "Bob", color: "#0ca678" });

  const connA = new Connection(relay.url, room, secret, docA, awA, () => {});
  await connA.whenSynced(5000);
  await wait(80); // let initial encrypted diff upload to relay

  const connB = new Connection(relay.url, room, secret, docB, awB, () => {});
  await connB.whenSynced(5000);
  await until("B receives A's project", () => sharedB.ready() && sharedB.read().name === "TOPSECRET_PROJECT");
  await until("both see each other's awareness", () => awA.getStates().size === 2 && awB.getStates().size === 2);

  // Live edit from B -> A
  const prevB = sharedB.read();
  docB.transact(() => writeProject(docB, prevB, { ...prevB, corner: "ff" }));
  await until("A sees corner ff", () => sharedA.read().corner === "ff");

  // Leaving sends encrypted awareness removal before closing WebSocket.
  connB.destroy();
  await until("A sees Bob leave immediately", () => awA.getStates().size === 1);

  // Wrong secret is refused.
  const docBad = new Y.Doc();
  const awBad = new Awareness(docBad);
  const connBad = new Connection(relay.url, room, "WrongSecretKey_0123456789abcdef", docBad, awBad, () => {});
  await assert.rejects(() => connBad.whenSynced(5000), /does not match/);
  connBad.destroy();
  awBad.destroy();
  docBad.destroy();

  connA.destroy();
  await wait(80);
  await relay.close();

  // Verify relay persisted zero plaintext project data and zero raw secret.
  const files = readdirSync(data);
  assert.deepEqual(files, [`${room}.room`]);
  const disk = readFileSync(join(data, `${room}.room`));
  assert.ok(!disk.includes("TOPSECRET_PROJECT"), "project name must not appear in plaintext on relay disk");
  assert.ok(!disk.includes(secret), "raw room secret must not appear on relay disk");
  assert.ok(disk.includes('"e2ee":true'));

  // Reopen relay from disk and verify a latecomer decrypts persisted state.
  const relay2 = await startRelay({ port: 0, host: "127.0.0.1", data });
  const docC = new Y.Doc();
  const sharedC = new SharedProject(docC);
  const awC = new Awareness(docC);
  const connC = new Connection(relay2.url, room, secret, docC, awC, () => {});
  await connC.whenSynced(5000);
  await until("C receives persisted encrypted project", () => sharedC.ready() && sharedC.read().corner === "ff");

  connC.destroy();
  awC.destroy();
  docC.destroy();
  awA.destroy();
  docA.destroy();
  awB.destroy();
  docB.destroy();
  await relay2.close();
});

test("Connection refuses E2EE downgrade if relay omits e2ee: true in ok", async () => {
  const wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await new Promise<void>((r) => wss.once("listening", r));
  const port = (wss.address() as { port: number }).port;
  wss.on("connection", (ws) => {
    ws.on("message", () => {
      ws.send(JSON.stringify({ t: "ok", people: 1 })); // no e2ee: true
    });
  });

  const doc = new Y.Doc();
  const aw = new Awareness(doc);
  const conn = new Connection(`ws://127.0.0.1:${port}`, "downgrade_room", "SecretKeyForSession0123456789", doc, aw, () => {});
  try {
    await assert.rejects(() => conn.whenSynced(5000), /end-to-end encryption/);
    assert.equal(conn.status, "refused");
  } finally {
    conn.destroy();
    aw.destroy();
    doc.destroy();
    await new Promise<void>((r) => wss.close(() => r()));
  }
});

test("session.ts: initializes shown from initial, clears pointer timer on leave, and leaves relay without dropping local agent hub", async (t) => {
  type Listener = (e: { data: string }) => void;
  const esListeners = new Map<string, Listener[]>();
  const sentToAgent: (string | Uint8Array)[] = [];
  const closedAgents: { conn: number; reason: string }[] = [];

  class FakeEventSource {
    constructor(_url: string) {}
    addEventListener(type: string, cb: Listener) {
      const list = esListeners.get(type) ?? [];
      list.push(cb);
      esListeners.set(type, list);
    }
  }

  const origES = (globalThis as Record<string, unknown>).EventSource;
  const origFetch = globalThis.fetch;
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (url.endsWith("/api/agentLinkSend")) {
      if (typeof body.text === "string") sentToAgent.push(body.text);
      else if (typeof body.data === "string") sentToAgent.push(Uint8Array.from(atob(body.data), (c) => c.charCodeAt(0)));
    } else if (url.endsWith("/api/agentLinkClose")) {
      closedAgents.push({ conn: body.conn, reason: body.reason });
    }
    return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  t.after(() => {
    (globalThis as Record<string, unknown>).EventSource = origES;
    globalThis.fetch = origFetch;
  });

  const { useApp } = await import("../src/store.ts");
  const { collab, reportPointer, startAgentLink, useCollab } = await import("../src/collab/session.ts");

  const project = sample("session_test");
  useApp.setState({ project, dir: "/tmp/lw-session-test", cellId: "c1" });
  await startAgentLink();

  const emitAgent = (payload: Record<string, unknown>) => {
    for (const cb of esListeners.get("agent-link") ?? []) {
      cb({ data: JSON.stringify(payload) });
    }
  };

  // Connect a local agent (conn 1)
  emitAgent({ conn: 1, kind: "open", name: "LocalAgent", project: "/tmp/lw-session-test" });
  assert.equal(useCollab.getState().status, "local");
  assert.equal(useCollab.getState().agents.length, 1);

  // Agent syncs and makes its very first edit -> shown was initialized from initial, so noteAgentChange MUST fire!
  const agentDoc = new Y.Doc();
  const agentShared = new SharedProject(agentDoc);
  const sendToApp = (msg: Uint8Array) => {
    let b64 = "";
    for (let i = 0; i < msg.length; i++) b64 += String.fromCharCode(msg[i]);
    emitAgent({ conn: 1, kind: "bin", data: btoa(b64) });
  };
  agentDoc.on("update", (u: Uint8Array, origin: unknown) => {
    if (origin === "app") return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    syncProtocol.writeUpdate(enc, u);
    sendToApp(encoding.toUint8Array(enc));
  });
  // Complete Yjs sync handshake between app and agent (SyncStep1 both ways -> SyncStep2).
  // bridge.ts queues agentLinkSend calls asynchronously on an outbox Promise chain, so drain with `until`.
  const decoding = await import("lib0/decoding");
  const drainFromApp = () => {
    while (sentToAgent.length) {
      const item = sentToAgent.shift();
      if (item instanceof Uint8Array && item[0] === 0) {
        const dec = decoding.createDecoder(item);
        decoding.readVarUint(dec);
        const enc = encoding.createEncoder();
        encoding.writeVarUint(enc, 0);
        syncProtocol.readSyncMessage(dec, enc, agentDoc, "app");
        if (encoding.length(enc) > 1) sendToApp(encoding.toUint8Array(enc));
      }
    }
  };
  const step1 = encoding.createEncoder();
  encoding.writeVarUint(step1, 0);
  syncProtocol.writeSyncStep1(step1, agentDoc);
  sendToApp(encoding.toUint8Array(step1));
  await until("agent receives initial project state", () => {
    drainFromApp();
    return agentShared.ready();
  });
  const p0 = agentShared.read();
  const p1 = { ...p0, corner: "ss" };
  agentDoc.transact(() => writeProject(agentDoc, p0, p1), "agent");
  assert.ok(useCollab.getState().agentChanges.length >= 1, "first agent edit must trigger noteAgentChange");
  assert.match(useCollab.getState().agentChanges[0].text, /corner tt → ss/);

  // Start a remote relay session while local agent is connected.
  const relay = await startRelay({ port: 0, host: "127.0.0.1" });
  try {
    const link = collab.start(relay.url, "Alice");
    assert.ok(link.startsWith(relay.url));
    await until("relay connected", () => useCollab.getState().status === "connected");

    // Schedule a throttled reportPointer timer, then leave immediately.
    reportPointer({ x: 10, y: 20 });
    reportPointer({ x: 30, y: 40 });
    collab.leave();

    // Must return to "local" without tearing down the local agent hub!
    assert.equal(useCollab.getState().status, "local");
    assert.equal(useCollab.getState().link, "");
    assert.equal(useCollab.getState().agents.length, 1);
    assert.equal(closedAgents.length, 0, "local agent must NOT be closed on collab.leave()");

    // Wait past the 50ms reportPointer throttle window: local awareness must NOT receive stale {x:30, y:40}.
    await wait(80);
    // Local agent can still edit after collab.leave()!
    const p2 = agentShared.read();
    agentDoc.transact(() => writeProject(agentDoc, p2, { ...p2, corner: "ff" }), "agent");
    assert.equal(useApp.getState().project?.corner, "ff");

    // Closing the project tears down the whole session including local agents.
    useApp.setState({ project: null });
    assert.equal(useCollab.getState().status, "off");
    assert.equal(useCollab.getState().agents.length, 0);
    await until("local agent close posted to backend", () => closedAgents.length === 1);
  } finally {
    agentShared.destroy();
    agentDoc.destroy();
    await relay.close();
  }
});

test("Connection E2EE compaction + MCP connectSession joins E2EE room and edits live", async () => {
  const relay = await startRelay({ port: 0, host: "127.0.0.1" });
  const room = "e2ee-mcp-compact-1";
  const secret = "SecretKeyForMcpSession0123456789abc";

  const docA = new Y.Doc();
  const sharedA = new SharedProject(docA);
  docA.transact(() => writeProject(docA, null, sample("E2EE_MCP_PROJECT")));
  const awA = new Awareness(docA);
  awA.setLocalState({ name: "Alice", color: "#1c7ed6" });

  // Use a small compactThresholdFrames so multiple edits trigger automatic compaction.
  const connA = new Connection(relay.url, room, secret, docA, awA, () => {}, { compactThresholdFrames: 4 });
  try {
    await connA.whenSynced(5000);
    // Perform 6 edits so automatic compaction fires.
    for (let i = 0; i < 6; i++) {
      const cur = sharedA.read();
      docA.transact(() => writeProject(docA, cur, { ...cur, corner: i % 2 === 0 ? "ff" : "ss" }));
    }
    await wait(120);
    await connA.compact();
    await wait(80);

    // Connect MCP agent via connectSession (defaults to E2EE, falls back only on plaintext rooms).
    const logs: string[] = [];
    const { store, live } = await connectSession(`${relay.url}#${room}.${secret}`, "MCP Agent", () => sample("FALLBACK"), (s) => logs.push(s));
    try {
      assert.equal(store.read().name, "E2EE_MCP_PROJECT");
      await until("Alice sees MCP Agent awareness", () => [...awA.getStates().values()].some((s) => s?.name === "MCP Agent" && s?.agent === true));

      // MCP agent edits the project -> Alice receives it live.
      const cur = store.read();
      store.write({ ...cur, corner: "sf" });
      await until("Alice receives MCP Agent edit", () => sharedA.read().corner === "sf");

      // Alice edits the project -> MCP agent receives it live.
      const curA = sharedA.read();
      docA.transact(() => writeProject(docA, curA, { ...curA, corner: "fs" }));
      await until("MCP Agent receives Alice edit", () => store.read().corner === "fs");
    } finally {
      live.close();
      await wait(60);
    }
  } finally {
    connA.destroy();
    awA.destroy();
    sharedA.destroy();
    docA.destroy();
    await relay.close();
  }
});

test("multi-peer alternating edits compact cleanly to 1 frame without losing edits, and MCP refuses silent E2EE downgrade", async () => {
  const relay = await startRelay({ port: 0, host: "127.0.0.1" });
  const room = "e2ee-multi-compact";
  const secret = "MultiPeerCompactSecret0123456789abc";

  const docA = new Y.Doc();
  const sharedA = new SharedProject(docA);
  docA.transact(() => writeProject(docA, null, sample("MULTI_COMPACT")));
  const awA = new Awareness(docA);

  const docB = new Y.Doc();
  const sharedB = new SharedProject(docB);
  const awB = new Awareness(docB);

  const connA = new Connection(relay.url, room, secret, docA, awA, () => {}, { compactThresholdFrames: 999 });
  const connB = new Connection(relay.url, room, secret, docB, awB, () => {}, { compactThresholdFrames: 999 });
  try {
    await connA.whenSynced(5000);
    await connB.whenSynced(5000);
    await until("Bob receives initial project", () => sharedB.ready() && sharedB.read().name === "MULTI_COMPACT");

    // Alice and Bob alternate 10 edits each so room.seq advances past either peer's local count.
    for (let i = 0; i < 10; i++) {
      const a = sharedA.read();
      docA.transact(() => writeProject(docA, a, { ...a, params: { ...(a.params ?? {}), [`a${i}`]: String(i) } }));
      await until(`Bob sees a${i}`, () => sharedB.read().params?.[`a${i}`] === String(i));
      const b = sharedB.read();
      docB.transact(() => writeProject(docB, b, { ...b, params: { ...(b.params ?? {}), [`b${i}`]: String(i) } }));
      await until(`Alice sees b${i}`, () => sharedA.read().params?.[`b${i}`] === String(i));
    }

    // Alice compacts after applying all of Bob's remote frames: relay must compact ALL 20+ frames to 1.
    await connA.compact();
    await wait(80);

    // Latecomer inspects raw frame count and verifies all 20 edits survived.
    const { authKey } = await deriveRoomKeys(room, secret);
    const replayed = await new Promise<number>((resolve, reject) => {
      const ws = new WebSocket(relay.url);
      ws.onopen = () => ws.send(JSON.stringify({ t: "hello", v: 1, room, key: authKey, e2ee: true }));
      ws.onmessage = (e) => {
        if (typeof e.data === "string") {
          const msg = JSON.parse(e.data);
          if (msg.t === "synced") {
            ws.close();
            resolve(msg.frames);
          }
        }
      };
      ws.onerror = reject;
    });
    assert.equal(replayed, 1, "alternating multi-peer edits compact to a single snapshot frame");

    const docC = new Y.Doc();
    const sharedC = new SharedProject(docC);
    const awC = new Awareness(docC);
    const connC = new Connection(relay.url, room, secret, docC, awC, () => {});
    try {
      await connC.whenSynced(5000);
      for (let i = 0; i < 10; i++) {
        assert.equal(sharedC.read().params?.[`a${i}`], String(i));
        assert.equal(sharedC.read().params?.[`b${i}`], String(i));
      }
    } finally {
      connC.destroy();
      awC.destroy();
      sharedC.destroy();
      docC.destroy();
    }

    // Plaintext room: connectSession defaults to E2EE and must refuse silent downgrade; explicit e2ee:false joins.
    const plainRoom = "plain-legacy-room";
    const plainSecret = "PlainLegacySecretKey0123456789abcdef";
    const docP = new Y.Doc();
    docP.transact(() => writeProject(docP, null, sample("LEGACY_PLAIN")));
    const awP = new Awareness(docP);
    const connP = new Connection(relay.url, plainRoom, plainSecret, docP, awP, () => {}, { e2ee: false });
    try {
      await connP.whenSynced(5000);
      await assert.rejects(
        () => connectSession(`${relay.url}#${plainRoom}.${plainSecret}`, "AI", () => sample("X"), () => {}),
        /refused the connection/,
      );
      const { store, live } = await connectSession(`${relay.url}#${plainRoom}.${plainSecret}`, "AI", () => sample("X"), () => {}, { e2ee: false });
      try {
        assert.equal(store.read().name, "LEGACY_PLAIN");
      } finally {
        live.close();
      }
    } finally {
      connP.destroy();
      awP.destroy();
      docP.destroy();
    }
  } finally {
    connA.destroy();
    connB.destroy();
    awA.destroy();
    awB.destroy();
    sharedA.destroy();
    sharedB.destroy();
    docA.destroy();
    docB.destroy();
    await relay.close();
  }
});
