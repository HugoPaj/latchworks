#!/usr/bin/env node
// Latchworks relay: passes live edits between the people working on the same project.
// The relay itself is relay.js; this file runs it from the command line.
//
//   node server.js [--port 5245] [--host 0.0.0.0] [--data <folder>]
//
// Every setting can also come from LATCHWORKS_RELAY_<NAME> (for example LATCHWORKS_RELAY_PORT).
// Licence: Apache-2.0.

import { DEFAULTS, startRelay } from "./relay.js";

function option(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1]) return process.argv[i + 1];
  return process.env[`LATCHWORKS_RELAY_${name.toUpperCase().replaceAll("-", "_")}`] ?? fallback;
}

const relay = await startRelay({
  port: Number(option("port", DEFAULTS.port)),
  host: option("host", DEFAULTS.host),
  data: option("data", DEFAULTS.data),
  maxMessage: Number(option("max-message", DEFAULTS.maxMessage)),
  maxDocument: Number(option("max-document", DEFAULTS.maxDocument)),
  maxTotalBytes: Number(option("max-total-bytes", DEFAULTS.maxTotalBytes)),
  maxPeople: Number(option("max-people", DEFAULTS.maxPeople)),
  maxRooms: Number(option("max-rooms", DEFAULTS.maxRooms)),
  maxConnections: Number(option("max-connections", DEFAULTS.maxConnections)),
  maxConnectionsPerIp: Number(option("max-connections-per-ip", DEFAULTS.maxConnectionsPerIp)),
  maxAwareness: Number(option("max-awareness", DEFAULTS.maxAwareness)),
  maxAwarenessClients: Number(option("max-awareness-clients", DEFAULTS.maxAwarenessClients)),
  rate: Number(option("rate", DEFAULTS.rate)),
  idleMinutes: Number(option("idle-minutes", DEFAULTS.idleMinutes)),
});
console.log(`Latchworks relay listening on ${relay.url}${relay.data ? `, keeping rooms in ${relay.data}` : ", rooms in memory only"}`);

async function shutdown() {
  await relay.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
