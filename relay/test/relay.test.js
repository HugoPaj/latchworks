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
import * as syncProtocol from "y-protocols/sync";
import { WebSocket } from "ws";
import * as Y from "yjs";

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
