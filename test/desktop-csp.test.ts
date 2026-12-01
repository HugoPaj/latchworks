// The desktop window's content security policy must let Tauri's IPC through. Without it Tauri
// falls back to message passing, binary replies arrive as arrays of numbers, and every
// simulation in the installed app fails ("Expected ArrayBuffer for the first argument").
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { asArrayBuffer } from "../app/src/bridge.ts";

test("the desktop window's content security policy allows Tauri's IPC on every OS", () => {
  const conf = JSON.parse(readFileSync(new URL("../app/src-tauri/tauri.conf.json", import.meta.url), "utf8"));
  const csp: string | null = conf.app.security.csp;
  if (csp === null) return; // no policy: nothing is blocked
  const connect = csp.split(";").map((d) => d.trim()).find((d) => d.startsWith("connect-src "));
  assert.ok(connect, "the policy has a connect-src directive");
  const sources = connect.split(/\s+/);
  // Linux and macOS use the ipc: scheme, Windows and Android http://ipc.localhost.
  for (const need of ["ipc:", "http://ipc.localhost"]) assert.ok(sources.includes(need), `connect-src lacks ${need}: add it in app/src-tauri/tauri.conf.json`);
});

test("a binary reply is read whichever way Tauri delivers it", () => {
  const bytes = Uint8Array.from([1, 2, 3, 250]);
  for (const reply of [bytes.buffer, bytes, new DataView(bytes.buffer), [1, 2, 3, 250]]) assert.deepEqual([...new Uint8Array(asArrayBuffer(reply))], [1, 2, 3, 250]);
  assert.throws(() => asArrayBuffer("text"), /not binary data.*Restart Latchworks/);
});
