# Compatibility

What stays stable between Latchworks releases, what a change to it needs, and how long old files
are read. The project format's code is `core/model/project-format.ts`; its tests are
`test/project-format.test.ts`.

## The promise

- **A project is always read.** Every project folder any release has saved opens in every later
  release, upgraded in memory. The first save writes the old files to
  `.latchworks/backup/<version>/` and says so once. There is no cut-off date.
- **A newer project is refused, never half read.** A folder saved by a newer format, or with one
  cell file from a newer format, is not opened. The message gives the format found, the format
  this release reads, and says to update Latchworks. The CLI exits 2 on it.
- **The automation surface changes by adding.** CLI commands, flags, exit codes and `--json`
  fields, and MCP tool names and arguments, get new members. Existing ones are not renamed or
  removed without the deprecation below.

## What is versioned today

| Format | Where | Version | Stable | When it is older | When it is newer |
|---|---|---|---|---|---|
| Project folder | `project.json` `format: "latchworks.project/<n>"`, each cell file `"latchworks.cell/<n>"` | 0 (`PROJECT_FORMAT_VERSION`) | yes | migrated (`PROJECT_MIGRATIONS`) | refused |
| PDK package | `pdks/<id>/pdk.json` and custom packages, `"latchworks.pdk/<n>"` | 0 (`PDK_FORMAT_VERSION`, also in `app/src-tauri/src/sim/pdk.rs`) | yes | migrated (`PDK_MIGRATIONS`) | refused |
| Hardened macro | `macros/<cell>/macro.json` `schemaVersion` | 1 (`MACRO_SCHEMA_VERSION`, `core/digital-macro.ts`) | yes | read | refused |
| Tapeout bundle manifest | `manifest.json` `"latchworks.tapeout/<n>"` | 1 | yes, written only | — | — |
| Spec results | `results/<cell>.specs.json` `"latchworks.specs/<n>"` | 0 | local results | ignored: run the specs again | ignored |
| Run history | `.latchworks/runs/` (`RUN_STORE`, `core/wire.ts` frames) | — | local working data | read when it can be | dropped |
| Crash recovery | `~/.latchworks/recovery`, `"latchworks.recovery/<n>"` | 0 | local | — | ignored |
| Sign-off cache | `<cache>/signoff-runs`, `"latchworks.signoff-cache/<n>"` | 1 | cache | run again | run again |
| App link | `~/.latchworks/live/<pid>.json`, `"latchworks.live/<n>"` | 0 | between the app and the MCP server of one release | ignored | ignored |
| Live session | the relay's room header (`latchworks.room/0`, `/1` for end-to-end encrypted rooms), the client's `hello` `v: 1` | 1 | between peers | refused by the relay | refused by the relay |
| Add-on catalog and bundled tools | `core/addons.json`, `tool.json` | per release (`addons-v1`, `signoff-tools-v1`) | pinned by hash | — | — |
| Plug-in manifest | `latchworks-plugin.json` `"latchworks.plugin/<n>"`, `requires.api` | 0, API 1 (`PLUGIN_FORMAT`, `PLUGIN_API_VERSION` in `core/plugins.ts`; also `app/src-tauri/src/plugins.rs`) | yes | an older API is off, with "Update the plug-in" | refused on install; an installed one is off, with "Update Latchworks" |
| Marketplace index | `marketplace.json` `"latchworks.marketplace/<n>"` | 0 (`MARKETPLACE_FORMAT`) | yes | — | refused, the cached copy kept |

`latchworks.circuit/0` (`core/netlist.ts`) is an in-memory form between the document model and
the netlister. It is never saved, so it is not on this list.

The project folder is versioned as a whole: a migration takes every file of a format-`n` folder
(project.json, cells/, rtl/) to format `n + 1`. So it may move a field between project.json and a
cell file, rename a field, or split a file. Fields added with a default that older releases ignore
need no bump: a new optional field is not a breaking change. Every field is listed in
`MIGRATED_PROJECT_FIELDS` / `MIGRATED_CELL_FIELDS` (`core/pdk-migrate.ts`). A new one fails the
typecheck and `test/project-field-matrix.test.ts` until it is decided there.

### Interfaces

| Interface | Stable part | Where it is held |
|---|---|---|
| CLI (`node tools/cli.ts`, `latchworks cli`) | command names, flags, exit codes (0 success, 1 a check failed, 2 usage or setup), `--json` fields | `COMMAND_FLAGS` from the usage text; `test/cli-mcp-parity.test.ts`; `test/mcp-contract-fuzz.test.ts` |
| MCP server (`latchworks mcp`) | tool names, argument names and shapes, reply fields | `tools/mcp-schemas.ts`; the same two tests |
| PDK package | the fields in `docs/pdk-package-format.md` | `pdk check`, `test/pdk-check.test.ts` |
| Plug-in API 1 | the manifest (`latchworks.plugin/0`), the PDK package format, the symbol format (`symbols/<name>.json`, xschem `.sym`), the tool description (the add-ons' `tool.json`), skills (`SKILL.md`) and Tcl scripts; docs/plugins.md | `plugin check`, `plugin test`; `test/plugins.test.ts`, `test/pdk-symbols.test.ts`; changed only as "What a breaking change needs" says |
| Python package `latchworks` (`python/`) | the wrappers' names and fields; it reads the CLI's `--json`, so it follows the CLI | `python/tests` |

The UI, `core/` and `app/` modules, and the dev backend are not interfaces. They change freely.

## What a breaking change needs

A breaking change renames or removes a field, a flag, a tool argument or a command, changes what one
means, or changes a format so that an older release would misread it. It needs all of these:

1. **A version bump.** For a saved format: bump its constant, and the literal type of
   `Project.format` in `core/model/types.ts` for a project. For the CLI or MCP: the release's
   version (below).
2. **A migration** from the previous format, appended to the chain (`PROJECT_MIGRATIONS[n].from === n`).
   It is a pure function of the files, with no I/O, so the app, the CLI, the MCP server and the dev
   backend all read the result the same way.
3. **Fixtures of the old format**, saved before the bump: `node tools/format-fixtures.ts` writes
   every starter template and the every-field project (`test/project-fixture.ts`) to
   `test/fixtures/projects/v<n>/`, each with the checks it gives. It refuses to write over a version
   that is already there. `test/project-format.test.ts` fails until the migration and the fixtures
   exist. From then on, every later release opens each fixture and gives the same checks.
4. **A release-notes entry** saying what changed and what a user or a script has to do.
5. **One release of deprecation warnings first**, for the CLI and MCP. The old flag, argument or
   tool keeps working for one release and says what replaces it. Only then is it removed. A saved
   format needs no deprecation: the migration is the transition.

## Version numbers

- Before 1.0 (now): `0.MINOR.PATCH`. A minor release may make a breaking change that follows the
  rules above. Projects are still always read.
- From 1.0: semantic versioning. A major release for a breaking change to the CLI, the MCP server
  or the plug-in API. A minor release for additions, including a new project format with its
  migration: newer releases still read older projects. A patch release for fixes.
- Format numbers are independent of the release number. They count changes to one format only.

## Reproducing work: version records and pins

Every simulation and sign-off result records what produced it (`RunVersions`,
`core/version-pins.ts`): the Latchworks version, the PDK id and version, the simulator and its
version, and each sign-off program with its version and where it was found (bundled, environment
variable, add-on or PATH). The record appears in:

- the CLI's `sim`, `verify` and `signoff` JSON
- the MCP server's `run_sim`, `run_specs_matrix` and `signoff` replies
- the app's run history
- a tapeout bundle's `manifest.json` (`versions`)

A project may pin versions in `project.json`:

```json
"pins": {
  "app": ">=0.3.23 <0.4.0",
  "simulators": { "ngspice": "47" },
  "tools": { "magic": "8.3.709", "klayout": "0.30.14" },
  "frozenAt": "2026-12-16T09:00:00.000Z"
}
```

The PDK's version is already pinned by the project's `pdk.version`. `app` takes an exact version, a
prefix (`0.3`), `^`, `~` or comparisons. Simulators and programs take the version they report.

When what is installed differs, the result is a warning that names the difference and says what
to do: install the pinned version, or freeze again to accept this one. It is shown by:

- `cli check` (a warning, never an error)
- `cli pins`, which exits 1
- `sim`, `verify` and `signoff`
- MCP `pin_versions` and the run and sign-off replies
- the app, as a toast when the project opens

"Tapeout freeze" (`cli pins --freeze`, MCP `pin_versions` `action: "freeze"`) sets every pin to what
is installed now. That is this Latchworks exactly, the installed PDK, and each simulator and program
that reports a version. `--clear` / `action: "clear"` removes them.

Not done yet:

- installing pinned versions side by side (an older PDK into the cache beside the bundled one, an
  older app)
- opening a pinned project read-only

See docs/ecosystem-plan.md G3.
