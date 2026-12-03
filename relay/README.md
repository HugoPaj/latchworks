# Latchworks relay

A small server that lets several people edit the same Latchworks project at once. It passes
edits and pointer positions between everyone who opened the same session link, and keeps
each session's merged design so people who join late or reconnect catch up.

Anyone can run one. Licence: Apache-2.0.

## Run it

Needs Node.js 20 or newer.

```sh
cd relay
npm ci
node server.js --host 0.0.0.0 --port 5245 --data ./rooms
```

In Latchworks, choose **Share**, open **Use another relay**, enter the relay address
(`ws://your-host:5245`, or a `wss://` address behind TLS) and start a session. Send the link
it shows to the people you want to work with; they choose **Join a live session** and paste it.

On one network you do not need to run this yourself: **Share → Host a session from this
computer** starts the same relay inside the app (`latchworks mcp --relay`). The relay code is
`relay.js`; `server.js` is its command line.

## Options

Each option can also be set as an environment variable, for example
`LATCHWORKS_RELAY_PORT=5245`.

| Option | Default | Meaning |
|---|---|---|
| `--port` | `5245` | Port to listen on. |
| `--host` | `127.0.0.1` | Address to listen on. Use `0.0.0.0` to accept connections from other machines. |
| `--data` | none | Folder in which sessions are kept across restarts. Without it they live in memory only. |
| `--max-people` | `32` | People per session. |
| `--max-rooms` | `2000` | Sessions held in memory at once. |
| `--max-message` | `8388608` | Largest single message, in bytes. |
| `--max-document` | `67108864` | Largest stored design per session, in bytes. |
| `--rate` | `120` | Sustained messages per second per connection (bursts of ten times that are allowed). |
| `--idle-minutes` | `60` | How long an empty session stays in memory. |
| `--trust-proxy` | off | Behind a reverse proxy, count connections per person by the address in `X-Forwarded-For` (also `TRUST_PROXY=1`). Leave it off when people connect directly. |

## Use TLS for anything beyond your own network

The relay itself speaks plain WebSocket. Put it behind a reverse proxy that terminates TLS
and forwards WebSocket upgrades, then use a `wss://` address. Example for Caddy:

```
relay.example.com {
    reverse_proxy 127.0.0.1:5245
}
```

Behind a proxy every connection arrives from the proxy's address, so start the relay with
`--trust-proxy` (or `TRUST_PROXY=1`) to have the per-address connection limit count the client
address the proxy adds to `X-Forwarded-For`. Without a proxy leave it off: anyone can send that
header.

The desktop app on macOS and Linux may refuse plain `ws://` addresses other than
`localhost`, as browsers do for secure pages.

## What it knows and what it keeps

- A session is a room id plus a random key; both are in the link. The first person to open
  a room sets its key. Everyone else must present the same key, or is refused. Anyone who
  has the link can read and change the design, so treat the link like a password.
- The relay has to hold the design to merge edits, so whoever runs the relay can read the
  designs that pass through it. Run your own for confidential work.
- Keys are stored only as SHA-256 hashes. Nothing about keys, rooms or designs is written
  to the log.
- With `--data`, each session is one `<room>.room` file. They are never deleted
  automatically: remove old files yourself. Without `--data`, a session disappears when
  the relay stops, or `--idle-minutes` after the last person leaves; people still
  connected simply bring it back when they reconnect.
- There are no accounts.

## Protocol

After the WebSocket opens the client sends one JSON text message,
`{"t":"hello","room":"…","key":"…"}`, and the relay answers `{"t":"ok"}` or
`{"t":"error","reason":"…"}` and closes with code 4401. After that, messages are binary:
a variable-length integer `0` followed by a [Yjs](https://github.com/yjs/yjs) sync message,
or `1` followed by a y-protocols awareness update, the same framing `y-websocket` uses.
Text messages after the handshake are ignored and can serve as keep-alives.

## Test

```sh
npm test
```
