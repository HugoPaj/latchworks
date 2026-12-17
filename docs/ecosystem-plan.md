# Ecosystem plan: plug-ins, foundry content, scripting, compatibility

> Draft, for discussion. Written 2026-12-16 after feedback from CHIPS (EPFL): a design tool earns
> its place by fitting the ecosystem (standard interfaces, other people's tools, foundry kits,
> scripting) and by being maintainable and backward compatible, not by doing everything itself.

## The end goal

Latchworks is the **design environment for open PDKs**: what Custom Compiler and PrimeWave are in
Synopsys's family (schematic, layout, test benches, corners, experiments, results), driving
standalone tools (ngspice, Xyce, VACASK, Magic, KLayout, Netgen, Yosys, openEMS) through standard
formats. Its built-in DRC, LVS and PEX are fast checks while editing; sign-off is always the
foundry's decks.

Latchworks replaces the way people work in the open toolchain (xschem, Magic and scripts) while
running the same trusted engines underneath. Newcomers start through Tiny Tapeout; existing
open-source designers bring their xschem and GDS designs in; and every design can go back out in
standard files whenever someone else needs it.

Everything below follows from that: other people must be able to add to Latchworks
without changing it (plug-ins), foundries must be able to ship their own content (PDK, PCells,
symbols), designers must be able to script it in the language they already use (Python), designs
must move freely in and out (interop), and a project made today must still open and reproduce
tomorrow (compatibility, updates, pinning).

## What exists to build on

| Need | Already there |
|---|---|
| PDK as data | `pdks/<id>/pdk.json`, `docs/pdk-package-format.md`, `pdk check`; nothing in `app/` or `core/` names a PDK |
| Installing pinned binaries | Add-ons: `core/addons.json` (SHA-256 and size per platform), `core/addons.ts`, `core/addons-node.ts`, `addons.rs`, Help → Add-ons. No archive is published yet: every pin is `null` |
| Tools as data | Sign-off `tool.json` (program, arguments, variables, `argStyle`), `core/signoff-tools.ts`; sign-off tools are found as `LATCHWORKS_<TOOL>` → bundled → PATH (EM tools and Xyce also look for an add-on) |
| Simulators | `core/simulators.json` (capabilities), adapters in `core/simulator-*.ts` (code), `SimulatorAdapter` registry |
| Fixed foundry cells | `layout.cells`, `core/foundry-cells.ts`: a foundry GDS structure placed as a device (the bipolars) |
| Standard formats | GDS, OASIS, LEF/DEF, Liberty, SPEF, SDF, SPICE/CDL, xschem (both ways), CACE, Touchstone |
| Scripting | CLI with `--json` (checkout only), Tcl with Magic's commands, MCP server (40 tools, shipped in the app) |
| Format versions | `latchworks.project/0`, `latchworks.pdk/0`; a newer project is refused, nothing is migrated |

Gaps the plan closes: no plug-in or marketplace format; foundries cannot ship layout generators or
symbols; no Python; simulators need TypeScript to add; no LibreLane or IIC-OSIC-TOOLS story; no
migrations, no updater, no version pinning; the installed app has no CLI (`latchworks mcp` only).

## Order

| Phase | Workstreams | Size | Why this order |
|---|---|---|---|
| 0 (before 10 Jan) | A. Position and document | S | Answers "what is the end goal"; no code |
| 1 | G1, G3, G4. Migrations, pinning, policy · E1. CLI in the app · F1. IIC-OSIC-TOOLS in CI | M | Before anyone depends on the formats; proves the tool fits the stack cheaply |
| 2 | F2–F3. LibreLane and ways out · C1. Symbols · G2. Updater · publish the add-ons | M | Fitting the ecosystem first, as CHIPS advised; the updater once releases are regular |
| 3 | B. Plug-in folders and one reviewed index · E2. Python over the CLI | M | Small, declarative plug-ins only; Python on the stable CLI |
| 4 | C3. Foundry PCells as fixed cells · C2. Importers (layer files, xschem symbols) | L | Needs B and a spike |
| later | I. Close the gaps: LibreLane, mixed-signal RTL simulation, more verification tools, periodic analyses on VACASK | L | So nobody has to leave Latchworks for one step of a project |
| later | B5 code plug-ins, verified badges, D2 check descriptions | — | Only when someone outside asks for them |
| cut | D1. Simulator descriptions in JSON | — | See D1 |
| ongoing | H. Maintainers and community | — | Not code; decides whether the rest survives |

Sizes: S under a week, M a few weeks, L a month or more, at the current pace.

Changed after an independent review (2026-12-16): interoperability moved ahead of the plug-in
library, which shrank to plug-in folders and one reviewed index; simulator descriptions cut;
Python over the CLI rather than the MCP server; foundry PCells as fixed cells first; three
factual corrections (sign-off tool lookup, bundled PDK data, the session handshake).

---

## A. Position and document (phase 0)

- README: the end-goal paragraph above, and what Latchworks is not (not a simulator, not a
  replacement for the sign-off tools).
- `docs/architecture.md`: the layers as separate boxes (editor, test benches and experiments,
  simulators, sign-off, extraction, EM, digital), the standard format on every arrow, which tools
  are bundled, which are add-ons, which come from PATH. Map it onto the Synopsys family once, so a
  reader from industry finds their bearings.
- `CONTRIBUTING.md`: how to build, test, where things live (a readable version of `AGENTS.md`'s
  layout), how to add a PDK, how a change is reviewed.
- `docs/compatibility.md`: the policy of G4, written first so the code follows it.

Done when: a newcomer can answer "where would my simulator / PDK / check go" from the docs alone.

## B. Plug-in library (phase 3; code plug-ins and badges later)

Modelled on Claude Code's plug-ins and marketplaces: a **plug-in** is a folder with a manifest
that bundles content of known kinds; a **marketplace** is a git repository with an index of
plug-ins. Anyone can publish a marketplace; users add the ones they trust.

### B1. Plug-in manifest

```jsonc
// latchworks-plugin.json
{
  "format": "latchworks.plugin/0",
  "id": "ihp-sg13g2",
  "name": "IHP SG13G2",
  "version": "2026.12.1",
  "publisher": "IHP",
  "license": "Apache-2.0",
  "requires": { "latchworks": ">=0.5", "api": 1 },
  "provides": {
    "pdks":       ["pdk/pdk.json"],
    "symbols":    ["symbols/"],
    "pcells":     ["pcells/pcells.json"],      // C3
    "simulators": ["simulators/xyce.json"],     // D1
    "tools":      ["tools/magic/tool.json"],    // D2
    "skills":     ["skills/sg13g2-tips/"],      // agent skills, as skills/ today
    "scripts":    ["scripts/*.tcl"]             // shown under Layout → Run script
  },
  "archives": { "linux-x64": { "url": "…", "sha256": "…", "size": 0 } }  // binaries, as add-ons
}
```

Kinds start **declarative only** (data, no code run by Latchworks): PDKs, symbols, tool and
simulator descriptions, measurements, scripts the user runs on purpose, skills. Code plug-ins
(Python or JavaScript run by the app) come later (B5).

### B2. Marketplace and who merges

- `marketplace.json` at the root of a git repository: each plug-in's id, version, source (a git
  URL at a commit, or an archive URL) and SHA-256. This is Claude Code's model: a marketplace is a
  repository with `.claude-plugin/marketplace.json`, and anyone can host one.
- The official one: `latchworks-plugins` on GitHub, added by default. Authors submit by pull
  request; CI runs `plugin check` and `plugin test`; a maintainer reviews and merges (today the
  project's author; named Polychips co-maintainers next, written in `CODEOWNERS`). A plug-in's own
  code stays in its author's repository and is pinned by commit, so its author maintains it.
- Anthropic and OpenAI both keep merging to their staff: Anthropic's official marketplace takes
  submissions through a form and reviews them; OpenAI's directory takes a ZIP from a verified
  developer identity, runs automated checks, then a human review. Neither lets outsiders merge.
- Others: a Polychips/EPFL one, a foundry's own (IHP's PDK and PCells), a lab's private one (a
  local folder or a private repository works too). These are not reviewed by us; the app says so
  when one is added.
- Help → Add-ons becomes **Plug-ins**: browse, install, update, remove, per marketplace; the CLI
  gets `plugins list|add-marketplace|install|update|remove` (and MCP its tool, by the parity
  table in `test/cli-mcp-parity.test.ts`).

### B3. Installer and trust

Generalise the add-on installer, which already does the hard parts: download to staging, refuse
unless hash and size match the pin, unpack with no entry or link leaving the folder, check, rename
into place, put the old copy back on failure. Add: `requires` checked against the app and the API
version before installing and on every update of the app (G2); a plug-in that no longer fits is
disabled with what to do, never half-loaded. A **verified** badge for plug-ins whose CI passes the
plug-in test suite (B6).

### B4. Move first-party content into plug-ins

The proof that the API is enough: SKY130, GF180MCU and IHP SG13G2, Xyce, VACASK, openEMS,
FastHenry and Yosys become plug-ins of the official marketplace. The installer still bundles the
three PDKs and the sign-off tools (offline install keeps working) as pre-installed plug-ins.
Anything that cannot be expressed as a plug-in is a gap in the API, fixed before release.

### B5. Code plug-ins (later)

PCells (C3), custom checks and importers need code. Options to decide by a spike: Python in a
subprocess speaking JSON over stdio (simplest, matches E2, no sandbox), or WebAssembly (sandboxed,
as Yosys already runs). A code plug-in declares what it may touch (files of the project, network)
and the user approves that once.

### B6. Plug-in API and tests

- `api: 1` covers the manifest, the PDK format, the symbol format, the tool and simulator
  descriptions. It changes only by the policy of G4.
- `node tools/cli.ts plugin check <dir>` (extends `pdk check`): manifest, every file it names,
  every kind validated; exit 1 on an error, each finding with a fix.
- A test suite a plug-in's CI runs (`plugin test`): a PDK plug-in's devices simulate, lay out and
  pass the built-in checks, as `test/composition-matrix-engine.test.ts` does for ours.

Done when: the three PDKs and Xyce install from the official marketplace, the app with none
installed still opens a project and says which plug-in it needs, and a third party's test PDK
plug-in installs from a marketplace of its own.

Done 2026-12-17 (phase 3, declarative plug-ins). docs/plugins.md is the format and how to use
it; AGENTS.md, "Plug-ins and marketplaces", is the code.

What was built:

- B1:
  - `latchworks-plugin.json` (`latchworks.plugin/0`) with pdks, symbols, tools in the add-ons'
    `tool.json` form, skills, scripts, and `archives` pinned as add-ons are.
  - `pcells` and `simulators` are refused, with why.
- B2:
  - Marketplaces are a git repository (GitHub without git through its tarball) or a folder.
  - The official one is listed by default. Any other is said to be unreviewed, in the CLI, the
    MCP tool and the dialog.
  - CLI `plugins list|add-marketplace|remove-marketplace|install|update|remove`. The MCP tool
    `plugins` is decided in the parity table (42 tools).
  - Help → Add-ons became Plug-ins: Installed, Marketplaces and Add-ons.
  - The desktop app runs the bundled CLI for the commands that change things
    (`app/src-tauri/src/plugins.rs`). It reads what is installed natively: PDKs, symbols, tools,
    scripts.
- B3:
  - The add-on installer, generalised: staging, the pin (the files' hash for git and folder
    sources, the archive's for archives), id and version against the manifest, `requires`, the
    platform archive by SHA-256 and size with no file replaced, safe unpacking, the plug-in
    check, a rename, and the old copy put back on failure.
  - `requires` is read again on every start. A plug-in an app update leaves behind is off, says
    what to do, and is named once in a toast.
- B4:
  - `pdks/*/latchworks-plugin.json` makes the three bundled PDKs plug-ins; their versions are
    held equal to pdk.json's by `test/plugins.test.ts`. The sign-off tools are the bundled
    plug-in `signoff-tools`.
  - A plug-in of a bundled id replaces the bundled package.
  - A project whose PDK is missing names the plug-in, offline from the marketplaces' last copies:
    in the CLI's error, and in the app's error with Plug-ins opened.
  - A third-party test PDK, from a marketplace of its own (a local git repository), installs,
    loads, updates, turns off on `requires` and is removed, in `test/plugins.test.ts`.
- B6:
  - `cli plugin check <dir>` extends `pdk check`, with findings carrying severity, path,
    message and fix, and exit 1 on an error.
  - `cli plugin test <dir>` runs the composition matrix's device circuits (now in
    `tools/device-matrix.ts`): built-in DRC and LVS clean, and the schematic and lumped
    extraction simulated when ngspice and the models are here. It skips and says otherwise.
  - Results: SKY130 lays out all 28 devices clean, and `nfet_01v8`, `res_high_po` and
    `cap_mim_m3_1` simulate.

The official index is published (2026-12-17) as https://github.com/HugoPaj/latchworks-plugins, the
three PDKs pinned at 7c57aea; its check workflow passes and installs all four plug-ins. It holds
`marketplace.json`, `sources.json`, `scripts/pin.mjs` (which writes the index and computes the
hashes Latchworks checks), `plugins/xyce/`, a README, `.github/CODEOWNERS` (HugoPaj), and
`.github/workflows/check.yml` (`pin.mjs --check`, `plugin check` and `plugin test` on every entry,
and an install of each from the marketplace).

It was tested against local git repositories made from it and from this tree. All four plug-ins
installed:

- the three PDKs from a git source at a commit, with the hashes equal to `plugin check`'s;
- Xyce through its pinned `addons-v1` archive.

A SKY130 project then simulated on the plug-in's Xyce with the plug-in's PDK.

Met:

- the three PDKs and Xyce install from a marketplace laid out as the official one;
- a third party's test PDK installs from its own.

Partly met: a project with no installed PDK does not open read-only. Opening it is refused with
the plug-in to install named, and Plug-ins opened on it.

Not met in the published sense: the PDK entries are left out of `marketplace.json` until
`pdks/*/latchworks-plugin.json` is committed and `pin.mjs --commit <sha>` pins that commit.

Left out, with why:

- Verified badges: they need the official CI to have run.
- VACASK, openEMS, FastHenry and Yosys as plug-ins of the official marketplace.
  - openEMS would be written as Xyce is.
  - FastHenry and Yosys ship in the app.
  - VACASK is the user's own build.
  - The phase asked for the PDKs and Xyce.
- A project opening read-only without its PDK: the editor needs the package for every view.

API gaps found:

- **PDK data.** A plug-in's PDK finds its models and decks in three places:
  - its own `data/` folder;
  - the bundled data at the same version;
  - the setup cache.
  A marketplace PDK of a new version therefore needs `npm run setup`, or its data in an `any`
  archive. Fetching upstream sources (`sources.lock.json`) is setup's, and is not a plug-in step.
- **PCells and simulator descriptions** wait for code plug-ins (B5) and D1.
- **The desktop app installs through its bundled CLI.** It cannot install while that executable
  is missing: a development build without LATCHWORKS_MCP_EXE.

## C. Foundry content (phases 2 and 4)

### C1. Symbols in the package

The format promised this since Phase 2 (`symbol` pointing at an SVG with pin anchors) and never
did it: the editor draws each device from its `kind`. Do it:
- `symbols/<name>.json` (or SVG with marked anchors): outline, pins by name, text slots for
  `display`. A device without one keeps today's drawing from its kind, so nothing breaks.
- An xschem `.sym` read as a symbol (`importXschem` already reads xschem's geometry), so a
  foundry's xschem library is its symbol set.

Done 2026-12-16. A device's `symbol` names `symbols/<name>.json` or an xschem `symbols/<name>.sym`
in the package folder:

- `core/model/pdk-symbol.ts` reads both: shapes, pins (by name, else by role), a box and the name
  and value slots.
- The loaders merge the folder in: `withSymbolFiles` for Node, `with_symbol_files` for the desktop
  app. `tools/bundle.ts` ships the folder.
- Every consumer uses the symbol: connectivity, label placement, the canvas, `renderSchematicSvg`
  and the xschem export (pins at the xschem symbol's own points). A device without a symbol, or
  with a broken one, keeps its kind's drawing.
- `pdk check` names a broken symbol, a missing one and a device pin the symbol lacks.
- `docs/pdk-package-format.md` (Symbols) documents the format. `test/pdk-symbols.test.ts` drives a
  custom package through each consumer.

Left out:

- None of the three bundled packages ships symbols yet: their devices draw as before.
- SVG symbols. JSON and xschem cover the need, and an SVG would need marked anchors.
- xschem texts other than `@name` and the first other `@` text.
- The xschem export does not write the package's symbols out as `.sym` files: it names the
  package's xschem symbol and keeps its pin points.

### C2. Import a PDK from existing formats

Start small: a documented package template, and `cli pdk import` for the two cheapest, most
useful sources:
- KLayout layer properties (`.lyp`) and technology (`.lyt`): layer names, GDS numbers, colours.
- xschem symbol library and SPICE models: the device list with pins and parameters.
Magic tech files and LEF technology only if a foundry asks. Each import says what it filled and
what it left for the author; `pdk check` runs on the result.

Evaluate `ciel` (successor to `volare`) for fetching versioned PDK data instead of our own
download code in `tools/setup.ts`.

Done when: importing IHP SG13G2's upstream layer and symbol files gives the layers and devices of
our package, with the differences explained.

Done 2026-12-17. `cli pdk import <packageDir> --lyt file.lyt --symbols dir --models dir
[--supply V]` writes a package folder: `pdk.json`, `symbols/`, and the model files under
`data/models/`.

- Layers (`core/pdk-import-layers.ts`): the `.lyp`'s names and GDS numbers, the `.lyt`'s grid and
  connectivity (the metal stack is read bottom up from it, else from the layers' names), and the
  `.map`'s label purposes. Colours are read but not kept: the format has no field for them.
- Devices (`core/pdk-import-devices.ts`): each xschem symbol of a device type becomes a device.
  Its pins are the model's subcircuit ports where they are words, else the symbol's; roles go by
  name, then by place. Its parameters come from the template, lengths in µm. Its SPICE line comes
  from the symbol's `format`, and a Tcl format falls back to pins, model and parameters with a note.
  The symbol is copied with its pins renamed to the device's.
- Models: the corners come from the corner library that reads the default NMOS's model. Every
  other corner library a device needs is a model set. The model types ngspice lacks are listed as
  plug-ins to compile.
- The xschem export section (symbol, attributes, corner code) is written too.
- The report says what was filled and what is left: manifest, design rules, routing unit,
  `layout.devices`, decks, ratings, temperature and compiled models. `pdk check` then runs on the
  folder: exit 1 until those are written, exit 2 on bad usage.

`test/pdk-import.test.ts` imports IHP-Open-PDK 266cbed6's own files
(`test/fixtures/pdk-import/ihp-sg13g2`, Apache-2.0, each file's SHA-256 pinned). The result
matches `pdks/ihp-sg13g2` on every layer by GDS number and name, and on every device by id, kind
and pins. It also matches on the corners and the five model sets, and on the four transistors'
SPICE lines. The differences are listed in the test, each with why:

- Layers: GatPoly's label purpose (IHP has no GatPoly.text), the inductor marker's pin and label
  purposes, and nSD, which the package leaves out.
- Device pin names: IHP's numbered subcircuit ports, PLUS/MINUS, bn. The roles always agree.
- Model sets: the ESD diodes' own set.
- `inductor2`: upstream it is `inductor.sym`.
- 16 symbols IHP has that the package does not offer: RF transistors, MOM and RF MIM capacitors,
  MOS capacitors, tap resistors, the isolation box, the Schottky diode, and a parasitic
  capacitance for annotation (not a device to lay out).

SKY130's and GF180MCU's `.lyp` and `.lyt` (open_pdks builds) were checked by hand while the layer
reader was written. SKY130 gives the package's layers except the N-well's pin and label. On
GF180MCU the metals get no pin purpose (the package uses the label layer as the pin), the MIM
(FuseTop) is not found by name, and Metal6 and its via are mapped although the package does not
use them. The hostile-input tables use both naming styles.

Left out:

- Magic tech files and LEF technology: no foundry asked.
- Rules, decks and `layout.devices`: nothing in these files says how a device is drawn.
- Monte Carlo lines, mismatch, measured noise, AVt and capacitance: `measure-*` fills the measured
  ones once the package installs.
- An MCP tool: the parity table says why. Importing is a one-off step before any project uses the
  package, and the server works on one project with an installed package.
- Symbols for devices with a terminal the symbol does not draw (IHP's resistors and the varactor,
  whose substrate is the `body` attribute). These keep their kind's drawing, with a note.

ciel, evaluated. ciel 3.3 is a Python CLI over open_pdks builds that are published as
`.tar.zst` per library on GitHub releases (`fossi-foundation/ciel-releases`, or ChipFoundry's
mirror). It enables one version per family under `PDK_ROOT`.

- What it would replace: the download step of `tools/setup.ts` for SKY130 and GF180MCU. That step
  already fetches ciel's own release tarballs (`sky130-2fdf40d5…/common.tar.zst` and the library
  archives) by URL. It would also replace IHP's raw-file downloads, if a ciel build of the commit
  we pin existed. ciel-releases has one IHP build, `ihp-sg13g2-ddb601a4` (April 2025: 332 MB of
  common files, 0.2 MB of `sg13g2_pr`), and none at 266cbed6.
- What we would lose:
  - Setup would need Python with ciel's dependencies on every computer and in the bundle.
    `npm run setup` and the app need only Node today.
  - ciel does not check a download's hash: it trusts the release's tag. Ours pins each archive's
    and file's SHA-256 (`sources.lock.json`, `subset[].sha256`).
  - ciel installs whole libraries. We take a subset (the pad library cut to 13 cells, Brotli-packed
    for the bundle).
  - ciel's version is an open_pdks commit. We pin IHP at an IHP-Open-PDK commit of our choice.
- Decision: do not adopt the tool. Keep reading ciel's release archives directly where they exist
  (SKY130, GF180MCU), with our hashes. The two prechecks keep running ciel itself in their own
  Python environments, as Tiny Tapeout and ChipFoundry do. Revisit if ciel publishes IHP builds at
  the commits we pin, or adds published hashes.

### C3. Foundry PCells

The answer to "devices you did not even think of": the foundry's own generator draws the device.

- A package names a PCell for a device: `layout.devices.<id>.pcell: { engine, library, cell,
  params: { w: "{w}", l: "{l}", nf: "{nf}" } }`.
- One engine: **KLayout Python PCells** (IHP's `sg13g2_pycell_lib`, GF180MCU's KLayout PCells).
  gdsfactory (IHP and GF180MCU have gdsfactory PDKs) only if a foundry asks.
- The generator asks the engine for the GDS at the instance's parameters, cached by package
  version, cell and parameters, and places it as a **fixed foundry cell** (`core/foundry-cells.ts`,
  a black box, as the bipolars are today); the foundry decks check it. `foundry-cells.ts` assumes
  static entries in `pdk.json`, so it learns cells made at run time.
- **The project keeps each generated cell** (`<project>/pcells/<device>-<params hash>.gds`, saved
  with the project, the engine's and the library's versions recorded beside it). A collaborator
  without Python opens, checks and signs off the design as it stands; only a new size needs the
  engine. The project holds the exact geometry that passed sign-off, whatever is installed later
  (G3). A cell whose library version differs from the installed one is kept, with a note.
- Reading the geometry back through `importGds` so the built-in checks see inside it comes later,
  per device, where it works: foundry PCells carry marker and recognition layers the package may not
  map.
- Our own generators stay as the default and the fallback; a package chooses per device.
- The runtime: Python with the `klayout` module (pip; headless `klayout.db`), separate from the
  Python people script with (E2). The bundled KLayout (`tools/signoff-tools/pack-klayout.sh`) stays
  batch-only with Ruby, and no Python is ever in the installer.
  1. For the spike: the user's own Python with `klayout` installed.
  2. Then an optional **PCell runtime add-on**, installed like the others (`core/addons.json`,
     pinned by SHA-256): a relocatable Python (python-build-standalone) with a pinned `klayout`
     wheel and whatever the PCell libraries import, for linux-x64, darwin-arm64 and win32-x64
     (the platforms the app and its sign-off programs are built for). The app offers it when a package names a PCell and none is found.
  3. Found as `LATCHWORKS_PYTHON`, else the add-on, else a Python on PATH that has `klayout`. The
     add-on comes before PATH: a system Python often lacks `klayout`, refuses `pip install`
     (externally managed), or has another `klayout` version, which would draw other geometry on
     another machine. The version used goes into the cell's record and the run's (G3).
  4. Without any: the device is drawn by our own generator, with a note saying why and offering
     the add-on.
- Licences: the add-on carries KLayout's Python module, so it is GPL-3.0 and ships its licence and
  source offer as the bundled KLayout does; python-build-standalone is under permissive licences.

**Spike first:**
- Do IHP's and GF180MCU's PCell libraries run on the pip module? They are written against KLayout's
  `pya`; test `pya` standing for `klayout.db` (`sys.modules["pya"] = klayout.db`) and whether any
  PCell calls the application-only part of `pya` (`Application`, dialogs, technology loading) or
  needs other packages (numpy, kfactory). On all three OSes, the Windows wheel included.
- How long does one device take, and does its GDS pass the decks beside ours?
- If the pip module cannot run them: an add-on KLayout built with Python instead (more to build,
  still never in the installer).

Done when: an IHP device drawn by IHP's PCell passes Magic DRC, KLayout DRC and both LVS decks
beside one of ours, in `npm run test:engine`.

Spike result (2026-12-17, Linux, Python 3.12, pip `klayout` 0.30.14, the bundled KLayout's version):

- IHP SG13G2 (`sg13g2_pycell_lib` at the package's pinned IHP-Open-PDK commit `266cbed`): runs on the
  pip module with `pya` made of `klayout.tl`, `klayout.db` and `klayout.rdb`. Its two submodules
  are needed (`pycell4klayout-api` at `9373e63`, which holds the `cni` package under
  `source/python`, and `pypreprocessor` at `cf1ff9b`); nothing else (it warns once per cell that
  `psutil` is missing, which only reads the process tree for `#ifdef`s). Importing it registers
  `SG13_dev` (bound to technology `sg13g2`, so the layout needs `technology_name = "sg13g2"`) with
  38 PCells in 0.2 s; a device takes 2 to 300 ms. Parameters are strings with units (`w: "1u"`,
  `ng: "2"`). The application-only `pya` it touches (`QProcess`, `FileDialog`) is on paths a
  headless run does not take.
- GF180MCU (`globalfoundries-pdk-libs-gf180mcu_fd_pr` at `ad8d90a`): two libraries. The
  gdsfactory one needs `gdsfactory~=7.9.4` (46 packages, 540 MB with pandas and numpy). The
  `klayout_api_cells` one (`gf180mcu_klayoutapi`, 31 PCells) needs only the pip module and draws a
  device in about 1 ms: use it. Parameters are numbers in µm (`w: 1.0`), the voltage and MIM
  options are choices (`volt: "3.3V"`, `mim_option: "MIM-B"`, `metal_level: "M5"`).
- The foundries' own KLayout DRC decks, run by the bundled KLayout on each flattened GDS: IHP's
  nmos (1 µm, 2 fingers), pmos, rsil, cmim and npn13G2, and GF180MCU's nfet, pfet,
  ppolyf_u_resistor, cap_mim (MIM-B on M5) and npn, are clean but for one context finding: the
  bare IHP nmos has no substrate tap within reach (LU.b), which a layout's ties give it. (An
  unknown choice value draws something else or nothing: MIM-A without its metal drew an empty cell.)
- Not yet spiked: Magic DRC and both LVS decks (they need the device placed in a layout with its
  schematic, which is the integration), macOS and Windows (the pip wheel exists for both), and
  SKY130, whose package has no KLayout PCell library upstream.

Done (2026-12-17):

- Format: `layout.pcellLibraries` and `layout.devices.<id>.pcell` (docs/pdk-package-format.md,
  Foundry PCells), held by `pdk check` (engine, paths, library, parameters against the device's,
  pins, keep-outs). IHP SG13G2's library is installed and pinned by `npm run setup` (the PDK's
  `pycell/` with its two submodules).
- Runtime: `LATCHWORKS_PYTHON`, the `pcell-runtime` add-on, then PATH, each checked by importing
  `klayout`, with Python's and KLayout's versions reported. One driver over JSON on stdin and stdout
  (`core/pcell-driver.ts`), run from Node (CLI, MCP, dev backend).
- Cells: keyed by SHA-256, cached in `<cache>/pcells/`, kept in the project as
  `pcells/<device>-<key>.gds` with a `latchworks.pcell/1` record. A project opens, checks and signs
  off from these files without Python. A cell of another library version is kept as drawn, with a
  note. Each is placed as a fixed foundry cell.
- Choice: opt-in (`pcells: true`). Ours is the default and the fallback, with a note that says why
  and offers the add-on. Opt-in because a layout must not change with what the computer that
  generates it has installed.
- Surfaces: CLI `pcells`, MCP `pcells` and `generate_and_verify_layout` `pcells` (parity table),
  the app's Generate options → Foundry PCells (the browser build, through the dev backend's `pcells`).
- Add-on: `tools/addons/build-pcell-runtime.sh` (python-build-standalone 20250106, CPython 3.12.8,
  pip `klayout` 0.30.14, all pinned) and its job in `addons.yml` for linux-x64, darwin-arm64
  and win32-x64. In `core/addons.json` with null pins: not built, not published.
- Proof: `test/pcell-engine.test.ts` (in `npm run test:engine`). IHP's `rsil`, `rppd` and `rhigh` drawn
  by IHP's PCell, alone at m=2 and beside an inverter of ours, are clean in Magic DRC, KLayout DRC,
  Netgen LVS and KLayout LVS. A schematic of another length fails both LVS decks. The project's cells
  sign off again with no Python.

Left out:

- IHP's `nmos`/`pmos`: the gate pin is bare poly with no contact, and the fingers' gates are not
  joined, so nothing climbs to it. `cmim`: its MINUS pin is the whole Metal5 bottom plate under the
  top plate, so a riser from it would cross the top plate. Both stay ours.
- GF180MCU's `klayout_api_cells`: they draw no pins or labels, so their terminals would have to be
  picked from the geometry. Not installed.
- The desktop app: it opens a saved layout that places PCell cells, but it neither draws new ones,
  reads `pcells/` (so Generate draws those devices itself, and GDS export and the decks refuse such a
  layout), nor writes `pcells/` on save (`PCELLS_NOT_IN_DESKTOP`). Next step: `latchworks-mcp --pcell` over stdin and
  stdout, as `--harden` is run, from a Rust command beside `harden_digital`.
- The add-on goes into a new release (`addons-v2`), with the catalog's `release` changed to match.

## D. Simulator and tool adapters (D1 cut, D2 later)

### D1. Simulator description (cut)

Cut after review. Xyce's adapter is some 400 lines of netlist rewriting and result reading
(`core/simulators.ts`); a description that only picks a built-in dialect cannot add a new simulator
(Spectre, HSPICE, Qucs-S), only rename a program that speaks one we have. The desktop backend also
starts each engine itself (`simulate`, `list_simulators` in `app/src-tauri/src/main.rs`). Instead:
document the TypeScript `SimulatorAdapter` interface in `docs/architecture.md`, and move the desktop
backend's engine runs onto one runner shared with Node before adding a fourth engine. The sketch
below is kept for reference only.

```jsonc
// simulators/<id>.json, a plug-in kind
{
  "id": "xyce", "label": "Xyce",
  "program": { "tool": "xyce" },                // found like the sign-off tools
  "args": ["-r", "{raw}", "{netlist}"],
  "dialect": "xyce",                             // one of the built-in netlist dialects
  "oneAnalysisPerRun": true,
  "results": [{ "format": "spice-raw", "file": "{raw}" },
              { "format": "prn", "file": "circuit.cir.NOISE.prn", "analysis": "noise" }],
  "names": "xyce",                               // how its vector names map to ngspice's
  "capabilities": { "harmonicBalance": true, "noise": true }
}
```

- Netlist dialects (`ngspice`, `xyce`, `vacask`) and result readers (SPICE raw, Xyce `.prn`,
  VACASK raw, Touchstone, CSV) stay in code: a description picks from them. A new dialect is a
  code change, or a code plug-in once B5 exists.
- The three adapters move onto the description, one at a time, with `test/xyce-engine.test.ts`,
  `test/vacask-engine.test.ts` and the HB tests unchanged.

### D2. Check and solver description

Generalise the sign-off `tool.json` and the `SignoffJob` shape (files, steps, outputs) into a
description a plug-in can ship for a new DRC, LVS, extraction or EM tool: inputs it takes (GDS,
OASIS, netlist, CDL, LEF), the steps, and its report in a known format. Standard report formats
to read: KLayout's RDB (`.lyrdb`, which `parseLyrdb` already reads), SPICE for extraction,
Touchstone for EM. A tool whose report is none of those needs a reader (code).

Done when: a stand-in simulator and a stand-in DRC tool, each a plug-in with no TypeScript,
run from the app and the CLI and show results.

## E. Scripting (phases 1 and 3)

### E1. The CLI in the installed app

The installed app runs `latchworks mcp` only; the CLI needs a checkout and Node. Ship it:
`latchworks cli <command> …` from the same single executable as the MCP server
(`tools/build-mcp.ts`), with the same flags and exit codes. Test in `tools/ci-check.ts` on every
OS.

Done 2026-12-16: `latchworks cli <command> …` (`cli` in `app/src-tauri/src/main.rs` starts the
bundled executable with `cli` and the arguments; its entry in `tools/build-mcp.ts` calls `runCli`).
`tools/ci-check.ts` runs `cli pdk check sky130 --json`, `cli new` and `cli check` on a temporary
folder, and a folder with no project exiting 2.

### E2. Python package

`pip install latchworks`, in `python/` in this repository:
- A thin wrapper over `latchworks cli … --json` (E1): one stateless call per command, the CLI's
  flags and exit codes as the one stable automation surface. The MCP server stays the agents'
  interface; its schemas are shaped for language models, and a long-lived stdio process adds
  failure modes a script does not need. Typed wrappers for the common commands: check, simulate,
  verify specs and corners, sign off, export.
- Python itself: the user's own (3.10 or later). Latchworks never starts this Python: the user runs
  their script, which calls the CLI, so there is nothing to find or bundle. People who script in
  Python have one; the app works without it. This is separate from the PCell runtime (C3).
- Results as NumPy arrays (a reader for SPICE raw files in Python).
- Works with the existing Python tools: write a GDS that `klayout.db` and gdsfactory read, run a
  cell from a cocotb or CACE flow.
- Example notebooks: a corner sweep, an optimisation loop, a batch sign-off.
Done when: the examples run in CI against the installed app on Linux, macOS and Windows.

Done 2026-12-17: `python/`, the `latchworks` package, for Python 3.10 or later with NumPy.

- It finds the CLI in this order:
  1. LATCHWORKS_CLI;
  2. the installed app (`/usr/bin/latchworks` or an AppImage on Linux,
     `/Applications/Latchworks.app` on macOS, `%LOCALAPPDATA%\Latchworks` on Windows);
  3. `node tools/cli.ts` of a checkout.
- Wrappers: `check`, `sim`, `verify`, `signoff`, `export`, `new` and `pdk` are typed; `run`
  takes any other command. Exit 2 raises with the CLI's message.
- `read_raw` reads ngspice's and Xyce's binary and ASCII raw files, real and complex, into NumPy.
  `cli sim --raw <dir>` writes each run's file, using `writeRaw` in `core/rawfile.ts`.
- Examples: a corner sweep, a compensation optimisation loop and a batch sign-off, on copies of
  `python/examples/projects/`.
- Tests: pytest, 17 tests here (the raw reader on files ngspice wrote, a stand-in CLI, and the
  real CLI). `build.yml` runs the tests and the three examples against the installed app on
  Linux, macOS and Windows.

Partly met: the CI job is written but has not run, since nothing was pushed.

Left out:

- Notebooks: the examples are scripts, which CI runs as they are.
- Checks against klayout.db, gdsfactory, cocotb and CACE.
- Publishing to PyPI. The name `latchworks` was free on PyPI on 2026-12-17: `pypi.org/pypi/latchworks/json`
  returned 404.

## F. Interoperability (phases 1 and 2)

### F1. IIC-OSIC-TOOLS (approved 2026-12-16)

- Run the CLI inside the image with its Magic, KLayout, Netgen, ngspice and Xyce from PATH (the
  lookup already supports PATH): a CI job on the image that runs `npm run test:engine`'s deck tests
  with the image's tools, so a version difference shows up.
- A doc: "Latchworks inside IIC-OSIC-TOOLS" (run the AppImage or the CLI there).
- Talk to the IIC-JKU maintainers about including it.

Done 2026-12-16: `.github/workflows/iic-osic-tools.yml` (by hand with any tag, and weekly) pulls
`hpretl/iic-osic-tools:2026.12` and runs `tools/iic-osic-tools-ci.sh` in it, one job per part:

- the sign-off engine tests of each PDK (`test/signoff-engine-<pdk>.test.ts`, IHP's pad ring
  apart) with `LATCHWORKS_SIGNOFF_REQUIRED=1` and `LATCHWORKS_SIGNOFF_TOOLS=""`
- `tools/correlation.ts`
- `test/xyce-engine.test.ts`

All of them use the image's Magic 8.3.715, KLayout 0.30.14, Netgen 1.5.336, ngspice 47 and
Xyce 7.10.0. The image runs with the runner's Node 24 mounted, because the image's Node is too old.
The doc is `docs/iic-osic-tools.md`. The YAML passes actionlint but has not run yet: there is no
Docker on the development machine.

Left: talking to the maintainers.

### F2. LibreLane and OpenROAD

The in-house digital flow becomes one choice, not a fork:
- `import-macro --librelane <runDir>`: take a LibreLane run's final GDS, LEF, Liberty, SPEF and
  powered netlist as a macro (the checks `importHardenedMacro` already does stay).
- Export a LibreLane `config.json` (RTL, SDC, die, pins, PDK) from the Digital workspace, so a block
  started here hardens in LibreLane.
- Later: OpenROAD as a hardening engine behind the same Harden button.

Done 2026-12-16. The config keys and the run layout are those of LibreLane 3.1.0.dev8 in
`hpretl/iic-osic-tools:2026.12`.

- Export (`core/librelane.ts`, `librelaneDesign`) writes `config.json`, `src/`, the SDC and
  `pin_order.cfg`. Pins follow Harden's sides (inputs west, outputs east), and the power grid
  takes the package's pitch, width and supply names.
  - CLI: `export --format librelane` (`--clock`, `--util`, `--die`).
  - MCP: `export_design`.
  - App: Digital → Output → LibreLane, which saves a zip.
- Import: `import-macro --librelane <runDir>` and MCP `import_hardened_macro` `librelane` read
  `final/`. The powered netlist becomes CDL against the package's standard cells; the import then
  runs `importHardenedMacro`'s checks.
- The fixture `test/fixtures/librelane/counter` comes from a real run in the image.
  `test/librelane-engine.test.ts` signs it off clean with Magic and Netgen, and a netlist with two
  flops swapped fails LVS. With LibreLane present, the test also exports a project, runs LibreLane,
  imports and signs off the result (the `librelane` part of `.github/workflows/iic-osic-tools.yml`).
  All three tests passed in the image on 2026-12-16, using the image's LibreLane, Magic and
  Netgen. The CI job itself has not run yet.

Left out:

- OpenROAD as a Harden engine.
- LibreLane's own sign-off results: the import runs our decks.
- Multi-corner Liberty: the import keeps the typical corner.
- A Run LibreLane button: the app exports the folder and the user runs LibreLane.

### F3. Ways out

Prove that a design made here opens elsewhere, as tests:
- Schematic to xschem and back (exists); layout to Magic (`.mag` via the Tcl `save`) and KLayout
  (GDS with the PDK's layer properties); a Tiny Tapeout submission that passes TT's own precheck
  (exists).
- A doc, "Leaving Latchworks": each file and the tool that reads it.

Done 2026-12-16:

- `docs/leaving-latchworks.md` lists each format, the tool that reads it and the test that
  proves it.
- `export --format lyp` (CLI) and MCP `export_design` `lyp` write the package's layers as KLayout
  layer properties (`core/klayout-lyp.ts`).
- The `.mag` that the Tcl `save` writes now carries Magic's port direction and use.
- `test/ways-out-engine.test.ts` has real KLayout open a GDS with its `.lyp` and every layer named,
  and real Magic load the `.mag` and save it back line for line.

Left out:

- CACE is not run under CACE itself; the round trip in our tests stands in.
- The LEF that Magic writes from our `.mag` differs in two known ways, both listed in the doc: a
  pin made from all the metal joined to its label, and ground given as INPUT.

## G. Compatibility, updates and pinning (phases 1 and 2)

### G1. Format migrations

- Each format (`latchworks.project`, `latchworks.pdk`, `latchworks.plugin`, the cell file) gets a
  chain of migrations, `/0 → /1 → …`, pure functions in `core/` so the app, CLI, MCP server and
  Python read the same thing.
- Opening an older project upgrades it in memory; the first save writes a backup of the old files
  in `.latchworks/backup/<version>/` and says so once.
- `test/fixtures/projects/v0/…`: real projects saved by each released format version (every
  template, one with every field: `test/project-fixture.ts`); every new version must open them,
  simulate and pass the same checks. A format bump without a migration and a fixture fails CI.
- Refusing a newer project stays, with the version needed and how to update.

Done 2026-12-16: the chain is in `core/model/project-format.ts` (`PROJECT_MIGRATIONS`,
`PDK_MIGRATIONS`, `migrateProjectFiles`, `migratePdkData`), and today it is the identity. Every
reader goes through it: the app's loader (`readProjectFiles`), the CLI, the MCP folder store and the
dev backend. The backup and its one notice are done.

The fixtures are in `test/fixtures/projects/v0/`: the ten starter templates and the every-field
project, each with its checks. They are written by `node tools/format-fixtures.ts`.
`test/project-format.test.ts` covers:

- each fixture through the three readers
- the guard on the version constants, the migrations and the fixtures
- a stand-in chain through the CLI, MCP and the app loader
- refusing a newer project, cell file and PDK package

Design choices:

- One version number for the whole folder: the cell files carry project.json's.
- A migration takes the folder's whole file map.

Left out:

- Simulating the fixtures. The checks only, since a netlister change may move a figure; the engine
  tests simulate the templates.
- The plug-in format, which does not exist yet.

### G2. Updates with a prompt

- Tauri 2's updater plugin: signed updates (a signing key in the release workflow's secrets),
  a `latest.json` per channel on the GitHub release that `build.yml` already publishes. On Linux it
  updates the AppImage only; `.deb` and `.rpm` users are told a new version exists and where to get it.
- How others do it: Claude Code updates itself in the background with two channels, `latest` and
  `stable` (about a week old, skipping releases with regressions), a `minimumVersion`, and
  `DISABLE_AUTOUPDATER`; Claude's and T3 Code's desktop apps download the update in the background
  and ask to restart (T3 Code through electron-updater from GitHub releases, stable and nightly).
- Ours: check on start and once a day, download in the background, then "Latchworks 0.4.0 is ready",
  the release notes, Restart now, Later, Skip this version. Channels: `stable` (the default) and
  `latest`. Off with a setting or `LATCHWORKS_NO_UPDATE` (labs and CI).
- Before updating: installed plug-ins checked against the new version's API (B3); a project that
  pins the current version (G3) is named in the prompt.

Done 2026-12-16, built and tested; signing configured the same day (Open decisions 1):

- `app/src-tauri/src/updater.rs` drives Tauri's updater plugin, setting the channel's endpoint at
  run time. Channels: `stable` (releases without a prerelease suffix) and `latest` (every
  release). Each channel has a `latest.json` on the `updater-<channel>` prerelease.
- The window checks on start and once a day, then downloads in the background. When the update is
  ready it shows the prompt: "Latchworks X is ready", the release notes, Restart now, Later and Skip
  this version. Restart now saves first and asks about running jobs. The prompt names any open
  project whose app pin the new version would leave.
- On Linux only the AppImage installs itself; a `.deb` or `.rpm` install is told to download from
  the release page.
- Off with Help → Updates, `LATCHWORKS_NO_UPDATE`, in a debug build, or while `tauri.conf.json`
  carries the placeholder public key.
- `build.yml` builds signed updater packages only when the `TAURI_SIGNING_PRIVATE_KEY` secret is
  set and the app has a public key. It then signs again the Windows installer that SignPath
  changed, and its release job writes `latest.json` (`tools/updater-manifest.ts`) onto the release
  and the channel prereleases. Without the secret, every one of these steps is skipped.

Left out:

- `stable` is not "about a week old, skipping regressions". It takes every release without a
  prerelease suffix; to hold a release back from stable, tag it `-rc.N` first.
- No `minimumVersion`.
- The plug-in check (B3): there are no plug-ins yet.
- Signed-version checking (`requireSignedVersion`) is off. Turn it on once the release job's Tauri
  CLI records the version in the signature; until then, a crafted `latest.json` could offer an
  older signed build.
- Only the main window checks. Other windows' unsaved changes are flushed by their own autosave
  and kept by crash recovery.

### Publishing the add-ons

Published 2026-12-17 as the `addons-v1` prerelease (openEMS on Linux, macOS and Windows, Xyce on
Linux and macOS, Yosys for every computer), pinned in `core/addons.json`; each archive was
installed from the release with `cli addons install` and its engine test passed from it. What
the first runs found: Homebrew no longer has TinyXML 1 (built from pinned source), macOS's bash
3.2 and an empty array, Trilinos 14.4's kokkos-kernels under Apple clang 17 (one declaration
added), `macos-relocate.sh` not following a copied library's `@rpath` libraries, and a test that
took openEMS for absent with its add-on installed.

Reviewed 2026-12-16. Read end to end; actionlint is not installed here, so the YAML was parsed and
its scripts checked with `bash -n`.

- The publish job ran even when a build had failed (`!cancelled()`), so it could publish a release
  missing a platform. Since a release is never added to afterwards, that platform would have no
  add-on until the next release. Publishing now needs every build to pass and all six archives
  present.
- The comment in `linux-relocate.sh` named ubuntu-22.04. The builds run on ubuntu-24.04, like the
  app's own build, and the comment now says so.

Left: a maintainer runs the workflow with "publish", then puts the printed pins into
`core/addons.json`.

### G3. Version pinning for work that must reproduce

- `project.json` may pin: the app version range, each plug-in's version (the PDK's is already
  pinned: `pdk: { id, version }`), the simulator and sign-off tool versions.
- A pinned project opened in another version says what differs and offers to open read-only,
  to accept the change, or to install the pinned versions side by side. PDK data is versioned in the
  cache (`<cache>/pdks/<id>/<version>`) but not in the installed app (`resources/pdk-data/<id>`), so
  an older PDK version has to be installed into the cache beside the bundled one.
- Every simulation and sign-off run records the versions that produced it (app, PDK, simulator,
  decks, tools): the sign-off cache already hashes them; write them into the run and the tapeout
  bundle.
- A "Tapeout freeze" switch that sets every pin to what is installed now.

Done 2026-12-16: `Project.pins` (`app` range, `simulators`, `tools`, `frozenAt`;
`core/version-pins.ts`), checked against what is installed and named with a fix:

- `cli check` (a warning), `cli pins` (exit 1), `sim`, `verify`, `signoff`
- MCP `pin_versions` and the run and sign-off replies
- a toast when the app opens the project

"Tapeout freeze" is `cli pins --freeze` and MCP `pin_versions` `action: "freeze"`. It pins this
Latchworks exactly, the installed PDK, and every simulator and program that reports a version.

Every simulation and sign-off result records `versions` (app, PDK, simulator, and each sign-off
program with its version and source) in:

- the CLI's and MCP's JSON
- the app's run history
- the tapeout manifest

Left out:

- opening read-only
- installing pinned versions side by side (an older PDK into the cache, an older app)
- plug-in versions (no plug-ins yet)

### G4. Policy

`docs/compatibility.md`: which formats and interfaces are stable (project, PDK, plug-in API, CLI
flags and exit codes, MCP tool schemas), what a breaking change needs (a version bump, a
migration, a release-notes entry, one release of deprecation warnings first), semantic versioning
from 1.0, and how long an old format is read (always, for projects).

Done 2026-12-16: `docs/compatibility.md`, with the formats versioned today and what each does when
older or newer.

### G5. Mixed versions in a live session

The session's `hello` already carries a protocol version (`v: 1`, `app/src/collab/connection.ts`),
but not the document format, and the relay cannot read an end-to-end encrypted session. Put the
format version in the shared document itself; a peer that finds a newer one stops editing and is
told to update. Clients already released cannot be made read-only, so the first format change
also bumps `v`, which they refuse.

Done when: a project saved by today's release opens in the next one after a format change, with
its backup written; the app prompts for and installs an update on all three OSes in CI; a pinned
project in a newer app says what changed.

## I. Close the gaps (later)

The steps people still leave Latchworks for. Each is a tool Latchworks drives and reads the
results of, as it does the sign-off decks, never a rewrite; each is also a first candidate for a
plug-in (B).

### I1. Large digital blocks

LibreLane as a second engine behind the same Harden button, for blocks past what our own flow
handles: Latchworks writes the LibreLane configuration from the Digital workspace (F2), runs it
(LibreLane's own installation, found like the other tools), and brings the result in through
`import-macro`'s checks. OpenROAD is already a named tool of `run_physical_tool` but runs nothing
yet (`OPENROAD_NOT_CONFIGURED` in `core/physical-tools.ts`). Our own flow stays the default for
small blocks.

### I2. Mixed-signal simulation at RTL

Today a digital block joins an analog simulation only once hardened, as a gate-level XSPICE model
(`core/digital-cosim.ts`). Add the RTL: ngspice's `d_cosim` code model with Verilator (check our
ngspice 47 build includes it), so a Verilog block runs against the analog netlist before it is
hardened; and cocotb test benches for the digital side.

### I3. More verification

CVC (circuit reliability and electrical rule checks), which ChipFoundry's precheck already runs
(`tools/cf-precheck.ts`), as a check of its own; CACE run directly on a design (we already export
its format); others as people ask.

### I4. Periodic analyses on VACASK

Neither ngspice nor Xyce has periodic noise (`.pnoise`, `.hbnoise`), so Latchworks has no
small-signal noise of a circuit in periodic steady state (README, Limitations). The VACASK in
IIC-OSIC-TOOLS 2026.12 (commit 74d7d6d, newer than the 0.3.4 Latchworks was written against) has
`pss` (shooting, driven or oscillator), `pac`, `pnoise` and `hbnoise`; Latchworks drives only its
`op`, `dc`, `ac`, `noise` and `tran` today (`core/simulator-vacask.ts`).

- Drive `pss`, `pac`, `pnoise` and `hbnoise` from the analysis settings when the cell's engine is
  VACASK and it reports them (`capabilities`), read their raw files into plots under the names the
  spec kinds already read, and refuse them on another engine with the reason.
- What it gives: a mixer's conversion gain and noise figure, a switched-capacitor or sampled
  circuit's noise, a driven circuit's jitter, and an oscillator's exact frequency and waveform
  (`pss` with `oscillator=1`) without a long transient.
- Oscillator phase noise stays on the transient method (`core/rf-phase-noise.ts`): VACASK's manual
  says `pnoise` does not compute it.
- Tests: an engine test on the image's VACASK (the IIC-OSIC-TOOLS job, F1): `pss` of a driven RC
  and an LC oscillator against a long transient, `pac` of a mixer against a small-amplitude
  transient, `pnoise` of a sampled RC against kT/C, each skipped without VACASK unless
  `LATCHWORKS_VACASK_REQUIRED=1`.
- Pin the VACASK version these were checked on; an older one without them is refused with the
  version needed.

## H. Maintainers and community (ongoing)

- Polychips: propose Latchworks as a Polychips project, with named co-maintainers, a weekly
  issue triage, and the plug-in library as the place new members start (a PDK plug-in or a
  checker is a self-contained first project).
- `good first issue` labels, a public roadmap (this document), a discussion forum.
- CHIPS: a short demo to Alexandre Levisse-Willommet after 10 January with phases 0–1 done.

## Risks

- One maintainer. Agents write code quickly; they do not hold a signing key, review plug-in pull
  requests or keep a public API frozen. Every stable interface promised (G4) is a cost; promise few.
- Licences. KLayout, Magic, Netgen and Xyce are GPL. Distributing their binaries, bundled or through
  the official index, needs their source offered and their licences shipped; `THIRD-PARTY-NOTICES.md`
  covers the bundled ones today. The PCell runtime add-on (C3) is GPL for the same reason.
- PCells may not run headless. If IHP's or GF180MCU's PCells need the full KLayout application,
  the pip module is not enough and C3 needs an add-on KLayout built with Python (see C3's spike).
- Time. Before 10 January only phase 0 is realistic.

## Decided

1. F1: tests may run in the IIC-OSIC-TOOLS image (2026-12-16).
2. Python is never in the installer (2026-12-16). Scripting (E2): the user's own Python, and the
   package wraps the CLI. PCells (C3): Python with the `klayout` module, the user's for the spike,
   then an optional pinned add-on found before PATH; without one, our own generators draw the
   device. Generated PCell cells are saved in the project, so opening and signing off a design
   needs no Python.
3. B2: the official index takes pull requests, reviewed and merged by the maintainers in
   `CODEOWNERS`; anyone may host an index of their own.

## Open decisions

1. G2: the update signing key. Done 2026-12-16: the key is `~/.tauri/latchworks-updater.key` on the
   maintainer's computer, its password beside it in `latchworks-updater.key.password`, both to be
   kept offline as well (a lost key strands every installed copy); the public key is in
   `tauri.conf.json`, and `TAURI_SIGNING_PRIVATE_KEY` and `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` are
   set on GitHub. From the next tag on, releases carry `latest.json`; copies older than that
   release do not update themselves. Still open: the Tauri CLI signs with `--app-version`, which
   `requireSignedVersion` checks, so the signed-version check can be turned on once the release
   job signs that way.
2. Whether `latchworks.project/1` is the moment to clean up anything in the project format we
   already want to change.
