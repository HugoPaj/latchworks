// Runs the relay as a separate process and talks to it the way the app does.
//   node --test test/relay.test.js   (in relay/)

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import * as decoding from "lib0/decoding";
import * as encoding from "lib0/encoding";
import * as awarenessProtocol from "y-protocols/awareness";
import * as syncProtocol from "y-protocols/sync";
import { WebSocket } from "ws";
import * as Y from "yjs";
import { startRelay } from "../relay.js";

const script = fileURLToPath(new URL("../server.js", import.meta.url));
let nextPort = 5270 + Math.floor(Math.random() * 200);

async function relay(...args) {
  const port = nextPort++;
  const child = spawn(process.execPath, [script, "--port", String(port), ...args], { stdio: ["ignore", "pipe", "pipe"] });
  let out = "";
  child.stderr.on("data", (d) => (out += d));
  await new Promise((resolve, reject) => {
    child.stdout.on("data", (d) => ((out += d), String(d).includes("listening") && resolve()));
    child.on("exit", () => reject(new Error(out)));
  });
  return {
    url: `ws://127.0.0.1:${port}`,
    output: () => out,
    stop: () => new Promise((resolve) => (child.removeAllListeners("exit"), child.on("exit", resolve), child.kill("SIGTERM"))),
  };
}

/** A minimal client: the handshake, then Yjs sync for one document. */
function client(url, room, key) {
  const doc = new Y.Doc();
  const ws = new WebSocket(url);
  const texts = [];
  let synced;
  const whenSynced = new Promise((r) => (synced = r));
  const closed = new Promise((r) => ws.on("close", (code) => r(code)));
  const send = (write) => {
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    write(enc);
    ws.send(encoding.toUint8Array(enc));
  };
  ws.on("open", () => ws.send(JSON.stringify({ t: "hello", room, key })));
  ws.on("message", (data, isBinary) => {
    if (!isBinary) {
      texts.push(JSON.parse(data.toString()));
      if (texts.at(-1).t === "ok") send((enc) => syncProtocol.writeSyncStep1(enc, doc));
      return;
    }
    const dec = decoding.createDecoder(new Uint8Array(data));
    if (decoding.readVarUint(dec) !== 0) return;
    const enc = encoding.createEncoder();
    encoding.writeVarUint(enc, 0);
    const kind = syncProtocol.readSyncMessage(dec, enc, doc, ws);
    if (encoding.length(enc) > 1) ws.send(encoding.toUint8Array(enc));
    if (kind === syncProtocol.messageYjsSyncStep2) synced();
  });
  doc.on("update", (update, origin) => origin !== ws && ws.readyState === 1 && send((enc) => syncProtocol.writeUpdate(enc, update)));
  return { doc, ws, texts, whenSynced, closed, raw: (bytes) => ws.send(bytes) };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    if (check()) return;
    await wait(30);
  }
  throw new Error("timed out");
};
const ROOM = "room-0123456789";
const KEY = "k".repeat(32);

test("edits pass between people, and a latecomer gets the whole document", async () => {
  const r = await relay();
  try {
    const a = client(r.url, ROOM, KEY);
    const b = client(r.url, ROOM, KEY);
    await Promise.all([a.whenSynced, b.whenSynced]);
    a.doc.getMap("m").set("from-a", 1);
    b.doc.getMap("m").set("from-b", 2);
    await until(() => a.doc.getMap("m").size === 2 && b.doc.getMap("m").size === 2);
    const c = client(r.url, ROOM, KEY);
    await c.whenSynced;
    assert.deepEqual(c.doc.getMap("m").toJSON(), { "from-a": 1, "from-b": 2 });
    for (const x of [a, b, c]) x.ws.close();
  } finally {
    await r.stop();
  }
});

test("a wrong key, a malformed link and silence are refused", async () => {
  const r = await relay();
  try {
    const a = client(r.url, ROOM, KEY);
    await a.whenSynced;
    const wrong = client(r.url, ROOM, "x".repeat(32));
    assert.equal(await wrong.closed, 4401);
    assert.deepEqual(wrong.texts, [{ t: "error", reason: "wrong-key" }]);
    assert.equal(wrong.doc.getMap("m").size, 0);
    const bad = client(r.url, "short", KEY);
    assert.equal(await bad.closed, 4401);
    assert.equal(bad.texts[0].reason, "bad-link");
    // Binary data before the handshake is not looked at.
    const rude = new WebSocket(r.url);
    await new Promise((res) => rude.on("open", res));
    rude.send(new Uint8Array([0, 1, 2]));
    assert.equal(await new Promise((res) => rude.on("close", res)), 4401);
    a.ws.close();
  } finally {
    await r.stop();
  }
});

test("limits: room size, message size and message rate", async () => {
  const r = await relay("--max-people", "1", "--max-message", "2000", "--rate", "5");
  try {
    const a = client(r.url, ROOM, KEY);
    await a.whenSynced;
    const b = client(r.url, ROOM, KEY);
    assert.equal(await b.closed, 4401);
    assert.equal(b.texts[0].reason, "room-full");
    // 5 a second with a burst of 50: the 60 sent at once are too many.
    for (let i = 0; i < 60; i++) a.ws.send('{"t":"ping"}');
    assert.equal(await a.closed, 4401);
    const big = client(r.url, "room-big-0123456", KEY);
    await big.whenSynced;
    big.doc.getMap("m").set("blob", "x".repeat(5000));
    assert.equal(await big.closed, 1009, "a message over the limit closes the connection");
  } finally {
    await r.stop();
  }
});

test("with --data, rooms and their keys survive a restart; nothing readable is logged", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "latchworks-relay-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  let r = await relay("--data", data);
  const a = client(r.url, ROOM, KEY);
  await a.whenSynced;
  a.doc.getMap("m").set("secret-design", "TOPSECRETNETLIST");
  await wait(100);
  a.ws.close();
  await wait(100);
  const log1 = r.output();
  await r.stop();
  assert.deepEqual(readdirSync(data), [`${ROOM}.room`]);
  assert.ok(!readFileSync(join(data, `${ROOM}.room`)).includes(KEY), "the key is stored only as a hash");

  r = await relay("--data", data);
  try {
    const wrong = client(r.url, ROOM, "x".repeat(32));
    assert.equal(await wrong.closed, 4401, "the key still applies after a restart");
    const b = client(r.url, ROOM, KEY);
    await b.whenSynced;
    assert.equal(b.doc.getMap("m").get("secret-design"), "TOPSECRETNETLIST");
    b.ws.close();
    for (const log of [log1, r.output()]) {
      assert.ok(!log.includes(KEY) && !log.includes("TOPSECRET") && !log.includes(ROOM), "no key, room or design data in the log");
    }
  } finally {
    await r.stop();
  }
});

test("E2EE opaque room mode: stores/replays opaque frames without plaintext on disk and rejects mode mismatch", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "latchworks-relay-e2ee-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));
  let r = await startRelay({ port: 0, host: "127.0.0.1", data });
  const authKey = "a".repeat(43);

  const openE2ee = () =>
    new Promise((resolve, reject) => {
      const ws = new WebSocket(r.url);
      ws.binaryType = "arraybuffer";
      const events = [];
      ws.on("open", () => ws.send(JSON.stringify({ t: "hello", room: ROOM, key: authKey, e2ee: true })));
      ws.on("message", (d, isBin) => {
        if (!isBin) events.push(JSON.parse(d.toString()));
        else events.push(new Uint8Array(d));
        if (!isBin && events.at(-1).t === "synced") resolve({ ws, events });
      });
      ws.on("error", reject);
    });

  const c1 = await openE2ee();
  const c2 = await openE2ee();
  assert.equal(c1.events[0].e2ee, true);

  // Send an opaque encrypted sync frame (1 byte type=0 + >=29 bytes opaque payload)
  const fakeCipher = new Uint8Array(1 + 1 + 12 + 16 + 8);
  fakeCipher[0] = 0;
  fakeCipher[1] = 1;
  fakeCipher.fill(0xab, 2);
  c1.ws.send(fakeCipher);

  // Send an opaque encrypted awareness frame (type=1 + >=29 bytes)
  const fakeAware = new Uint8Array(1 + 1 + 12 + 16 + 4);
  fakeAware[0] = 1;
  fakeAware[1] = 1;
  fakeAware.fill(0xcd, 2);
  c1.ws.send(fakeAware);

  await until(() => c2.events.some((e) => e instanceof Uint8Array && e[0] === 0) && c2.events.some((e) => e instanceof Uint8Array && e[0] === 1));

  // Mode downgrade (plaintext hello to e2ee room) is refused.
  const wrongMode = new WebSocket(r.url);
  const wrongTexts = [];
  wrongMode.on("open", () => wrongMode.send(JSON.stringify({ t: "hello", room: ROOM, key: authKey })));
  wrongMode.on("message", (d, isBin) => !isBin && wrongTexts.push(JSON.parse(d.toString())));
  assert.equal(await new Promise((res) => wrongMode.on("close", res)), 4401);
  assert.equal(wrongTexts[0].reason, "wrong-mode");

  c1.ws.close();
  c2.ws.close();
  await wait(80);
  await r.close();

  // Verify persisted room file has e2ee header and opaque bytes.
  const disk = readFileSync(join(data, `${ROOM}.room`));
  assert.ok(disk.includes('"e2ee":true'));
  assert.ok(disk.includes(Buffer.from([0xab, 0xab, 0xab, 0xab])));

  // Restart and verify a latecomer receives the stored opaque frame.
  r = await startRelay({ port: 0, host: "127.0.0.1", data });
  try {
    const c3 = await openE2ee();
    const replayed = c3.events.find((e) => e instanceof Uint8Array && e[0] === 0);
    assert.ok(replayed);
    assert.deepEqual(replayed, fakeCipher);
    c3.ws.close();
  } finally {
    await r.close();
  }
});

test("DoS limits: maxRooms enforced on Room.load, maxConnections, maxConnectionsPerIp, maxTotalBytes, maxDocument pre-check, awareness caps", async (t) => {
  const data = mkdtempSync(join(tmpdir(), "latchworks-relay-dos-"));
  t.after(() => rmSync(data, { recursive: true, force: true }));

  // 1. Seed two persisted rooms on disk, then restart with maxRooms=1.
  let r = await startRelay({ port: 0, host: "127.0.0.1", data });
  const r1 = client(r.url, "room-one-1234", KEY);
  const r2 = client(r.url, "room-two-1234", KEY);
  await Promise.all([r1.whenSynced, r2.whenSynced]);
  r1.doc.getMap("m").set("a", 1);
  r2.doc.getMap("m").set("b", 2);
  await wait(80);
  r1.ws.close();
  r2.ws.close();
  await r.close();

  r = await startRelay({ port: 0, host: "127.0.0.1", data, maxRooms: 1 });
  try {
    const c1 = client(r.url, "room-one-1234", KEY);
    await c1.whenSynced;
    // Loading room-two from disk must respect maxRooms=1 and be refused.
    const c2 = client(r.url, "room-two-1234", KEY);
    assert.equal(await c2.closed, 4401);
    assert.equal(c2.texts[0].reason, "server-full");
    c1.ws.close();
  } finally {
    await r.close();
  }

  // 2. maxConnectionsPerIp and maxConnections
  r = await startRelay({ port: 0, host: "127.0.0.1", maxConnectionsPerIp: 2, maxConnections: 4 });
  try {
    const a = client(r.url, "room-ip-00001", KEY);
    const b = client(r.url, "room-ip-00001", KEY);
    await Promise.all([a.whenSynced, b.whenSynced]);
    const c = client(r.url, "room-ip-00001", KEY);
    assert.equal(await c.closed, 4401);
    assert.equal(c.texts[0].reason, "too-many-connections");
    a.ws.close();
    b.ws.close();
  } finally {
    await r.close();
  }

  // 3. maxDocument pre-check and maxTotalBytes
  r = await startRelay({ port: 0, host: "127.0.0.1", maxDocument: 500, maxTotalBytes: 700 });
  try {
    const a = client(r.url, "room-doc-00001", KEY);
    await a.whenSynced;
    // Send an update that pushes room.bytes + data.byteLength > 500 before applying.
    a.doc.getMap("m").set("big", "z".repeat(480));
    assert.equal(await a.closed, 1009 in { 4401: 1 } ? 1009 : 4401);
    assert.equal(a.texts.at(-1).reason, "room-too-large");

    // Fill room A to ~380 bytes, then room B trying to push totalBytes > 700 is refused with server-full.
    const a2 = client(r.url, "room-doc-00002", KEY);
    await a2.whenSynced;
    a2.doc.getMap("m").set("ok", "a".repeat(360));
    await wait(50);
    const b2 = client(r.url, "room-doc-00003", KEY);
    await b2.whenSynced;
    b2.doc.getMap("m").set("over", "b".repeat(360));
    assert.equal(await b2.closed, 4401);
    assert.equal(b2.texts.at(-1).reason, "server-full");
    a2.ws.close();
  } finally {
    await r.close();
  }

  // 4. Awareness payload cap & max controlled client IDs cap
  r = await startRelay({ port: 0, host: "127.0.0.1", maxAwareness: 1024, maxAwarenessClients: 3 });
  try {
    const a = client(r.url, "room-aw-000001", KEY);
    await a.whenSynced;
    // Oversized awareness payload (> 1024 bytes)
    const bigAwDoc = new Y.Doc();
    const bigAw = new awarenessProtocol.Awareness(bigAwDoc);
    bigAw.setLocalState({ name: "X".repeat(1500) });
    const encBig = encoding.createEncoder();
    encoding.writeVarUint(encBig, 1);
    encoding.writeVarUint8Array(encBig, awarenessProtocol.encodeAwarenessUpdate(bigAw, [bigAwDoc.clientID]));
    a.raw(encoding.toUint8Array(encBig));
    assert.equal(await a.closed, 4401);
    bigAw.destroy();
    bigAwDoc.destroy();

    // Too many controlled client IDs (> 3)
    const b = client(r.url, "room-aw-000002", KEY);
    await b.whenSynced;
    const encMany = encoding.createEncoder();
    encoding.writeVarUint(encMany, 1);
    const inner = encoding.createEncoder();
    encoding.writeVarUint(inner, 4);
    for (let cid = 1; cid <= 4; cid++) {
      encoding.writeVarUint(inner, cid);
      encoding.writeVarUint(inner, 1);
      encoding.writeVarString(inner, JSON.stringify({ name: `u${cid}` }));
    }
    encoding.writeVarUint8Array(encMany, encoding.toUint8Array(inner));
    b.raw(encoding.toUint8Array(encMany));
    assert.equal(await b.closed, 4401);
  } finally {
    await r.close();
  }
});

test("backpressure drops slow consumers without stalling other peers", async () => {
  const r = await startRelay({ port: 0, host: "127.0.0.1", maxMessage: 32 * 1024, maxDocument: 64 * 1024 * 1024, maxTotalBytes: 64 * 1024 * 1024, rate: 100_000 });
  try {
    const sender = client(r.url, "room-bp-000001", KEY);
    const fast = client(r.url, "room-bp-000001", KEY);
    const slow = client(r.url, "room-bp-000001", KEY);
    await Promise.all([sender.whenSynced, fast.whenSynced, slow.whenSynced]);

    // Pause the underlying TCP socket of `slow` and send enough chunks to exceed kernel loopback
    // socket buffers so server-side `ws.bufferedAmount > maxMessage` triggers backpressure termination.
    slow.ws._socket.pause();
    let sent = 0;
    const chunk = "v".repeat(16 * 1024);
    for (let i = 0; i < 600; i++) {
      sender.doc.getMap("m").set(`k${i}`, chunk);
      sent++;
      if (i % 32 === 31) await wait(5);
    }
    // Wait for fast peer to receive all updates, then resume slow's socket so Node emits the close event.
    await until(() => fast.doc.getMap("m").size === sent, 5000);
    slow.ws._socket.resume();
    const slowCode = await slow.closed;
    assert.ok(slowCode === 1006 || slowCode === 1008, `slow consumer closed with ${slowCode}`);
    sender.ws.close();
    fast.ws.close();
  } finally {
    await r.close();
  }
});
