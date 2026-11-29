# Working on Latchworks (for developers and AI agents)

## Layout

```
app/       desktop app: React UI (app/src), Rust/Tauri backend (app/src-tauri)
  src/model/    project model, checks, specs, layout store, connectivity
  src/collab/   live sessions (Yjs document, presence, relay connection)
  src/ui/       ribbon, panels, dialogs
core/      PDK-agnostic engine: netlister, ngspice/Xyce/VACASK runners, raw files,
           measurements, layout/DRC/LVS/PEX, optimizer, SOA lint, tapeout
pdks/      one package per PDK (SKY130, GF180MCU, IHP SG13G2)
relay/     self-hostable relay for live sessions
tools/     cli.ts, mcp-server.ts, setup, bundling, CI checks, dev backend
test/      unit (*.test.ts) and simulator (*-engine.test.ts) suites
skills/    agent skills (latchworks-ic-design)
```

Nothing in `app/` or `core/` names a PDK; everything process-specific comes from `pdks/`.

## Running things

Node 24 or later runs the TypeScript directly; there is no build step for `core/` or `tools/`.

| What | Command |
|---|---|
| Unit tests (fast, no simulator) | `npm test` |
| Install ngspice, PDK models, plug-ins | `npm run setup` |
| Simulator tests on every PDK | `npm run test:engine` |
| App type-check / tests / web build | `cd app && npm ci && npm run typecheck && npm test && npm run build` |
| App in a browser with a dev backend | `cd app && npm run backend` and `npm run dev` |
| Desktop app | `cd app && npx tauri dev` |
| MCP server executable (into app resources, Node 26) | `node tools/build-mcp.ts` |

New unit suites must be added to the `test` script in `package.json`; CI runs exactly that.

## Headless CLI

```
node tools/cli.ts check   <projectDir> [--cell name] [--json]
node tools/cli.ts sim     <projectDir> [--cell name] [--corner id] [--engine ngspice|xyce|vacask] [--json]
node tools/cli.ts verify  <projectDir> [--cell name] [--json]
node tools/cli.ts export  <projectDir> --format spice|xschem|cace|gds|lef|lib|tapeout --out <dir>
node tools/cli.ts migrate <projectDir> --to <pdkId> --out <dir>
```

Exit codes: 0 success, 1 a check, spec or simulation failed, 2 bad usage or setup.

## MCP server

`tools/mcp-server.ts` (stdio) exposes the design to MCP clients:

- **Project folder**: `node tools/mcp-server.ts --project <dir>`. When the desktop app on this
  computer has that project open, the server attaches to it and edits it live (no relay, no
  link): the window shows each edit at once, Ctrl+Z there undoes it, and the app saves as
  usual. Otherwise it reads and writes the folder, and an open window reloads (and merges)
  when the files change. It keeps looking for the app, so opening it later works too.
  `--no-app` keeps it on the folder. Without `--project` it uses whatever project the app has open.
- **Live peer**: `node tools/mcp-server.ts --session <ws://relay#room.key> --name <agent>`
  joins a live session through a relay, for an agent on another computer.
- **Relay**: `node tools/mcp-server.ts --relay [--host 0.0.0.0] [--port 5245]` hosts a relay
  (`relay/relay.js`); the app's **Share → Host a session from this computer** runs this.

How the app is found: while it runs it listens on 127.0.0.1 and writes
`~/.latchworks/live/<pid>.json` (port, random key, open project; owner-only). The backend side
is `app/src-tauri/src/agent_link.rs` (mirrored for the browser build in
`tools/dev-agent-link.ts`), the window side `app/src/collab/agent-link.ts`, the server side
`tools/app-link.ts`. `LATCHWORKS_LIVE_DIR` moves the folder (tests). `npm run test:engine`
covers it with a stand-in app, `app/test/agent-live.e2e.ts` through the real UI, and
`tools/ci-check.ts` in the installed desktop app on every OS.

The desktop app ships the server as a single executable at `resources/mcp/latchworks-mcp`
(`.exe` on Windows) inside its resource folder, and starts it with `latchworks mcp <flags>`
(`app/src-tauri/src/main.rs`). Client configs point at the app (or the AppImage file), never
at the executable inside it, so they survive updates and work from an AppImage. The executable
is built by `node tools/build-mcp.ts`, run by `tools/bundle.ts`; both need **Node 26 or later**
(for `node --build-sea`) and `cd app && npm ci`, while everything else runs on Node 24. It
finds the bundled ngspice and PDKs next to it (`LATCHWORKS_RESOURCES` overrides the folder).
`node tools/mcp-smoke.ts <app> mcp` proves an installed copy works.

In the app, **Export → Together → AI Agent** (or Simulate → Inspect) gives the one command
that connects Claude Code (`claude mcp add --scope user latchworks -- <app> mcp --project <dir>`,
quoted for PowerShell or bash), configs for Claude Desktop, Codex, Cursor and Antigravity, the
agents connected now with their latest edits, and copies a compact **design brief** (checks, failing specs with worst
corner and Cpk, devices out of saturation, DRC/LVS) to paste into the agent's chat.

For the design workflow an agent should follow, read
[`skills/latchworks-ic-design/SKILL.md`](skills/latchworks-ic-design/SKILL.md).

## Conventions

- Keep `core/` free of DOM and app imports; keep pure logic out of React components so
  the CLI, MCP server and tests can share it (for example `app/src/ui/agent-brief.ts`).
- Tests import `.ts` files directly; use `import type` for type-only imports.
- Every user-visible message says what to do next. Checks always carry a fix.
