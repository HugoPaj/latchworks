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

`tools/mcp-server.ts` (stdio) exposes the design to MCP clients in one of two modes:

- **Project folder**: `node tools/mcp-server.ts --project <dir>` reads and writes a saved
  project headlessly. Reopen it in the app to see the changes.
- **Live peer**: `node tools/mcp-server.ts --session <ws://relay#room.key> --name <agent>`
  joins a running live session as another participant. The people in the session see the
  agent's cursor and edits as they happen, and its undo history stays separate from theirs.

The desktop app ships the server as a single executable at `resources/mcp/latchworks-mcp`
(`.exe` on Windows) inside its resource folder, and starts it with `latchworks mcp <flags>`
(`app/src-tauri/src/main.rs`). Client configs point at the app (or the AppImage file), never
at the executable inside it, so they survive updates and work from an AppImage. The executable
is built by `node tools/build-mcp.ts`, run by `tools/bundle.ts`; both need **Node 26 or later**
(for `node --build-sea`) and `cd app && npm ci`, while everything else runs on Node 24. It
finds the bundled ngspice and PDKs next to it (`LATCHWORKS_RESOURCES` overrides the folder).
`node tools/mcp-smoke.ts <app> mcp` proves an installed copy works.

In the app, **Export → Together → AI Agent** (or Simulate → Inspect) builds the client config
for Claude Code, Claude Desktop, Codex, Cursor and Antigravity, can start a live session
for the agent, and copies a compact **design brief** (checks, failing specs with worst
corner and Cpk, devices out of saturation, DRC/LVS) to paste into the agent's chat.

For the design workflow an agent should follow, read
[`skills/latchworks-ic-design/SKILL.md`](skills/latchworks-ic-design/SKILL.md).

## Conventions

- Keep `core/` free of DOM and app imports; keep pure logic out of React components so
  the CLI, MCP server and tests can share it (for example `app/src/ui/agent-brief.ts`).
- Tests import `.ts` files directly; use `import type` for type-only imports.
- Every user-visible message says what to do next. Checks always carry a fix.
