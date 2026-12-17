// The CLI and the MCP server do the same work: every flag of every CLI command is decided here,
// as the MCP argument that does it (on the command's tool or another), a field of a patch op, or
// why an agent has no need of it. A flag added to the CLI's usage fails this test until it is
// decided, and an argument named here that a tool's schema lacks fails it too.

import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMAND_FLAGS } from "../tools/cli.ts";
import { TOOL_SCHEMAS } from "../tools/mcp-schemas.ts";

/** Where a flag's work is done: the command's tool's argument, another tool('s argument), a patch op's field, or why not. */
type Decision = string | { tool: string; arg?: string } | { op: string; field: string } | { why: string };
type Command = { tool: string; flags: Record<string, Decision> } | { why: string };

/** Every command takes these: an agent reads JSON always, and tools/list is its help. */
const EVERY = new Set(["help", "json"]);

const PARITY: Record<string, Command> = {
  new: { why: "An MCP server works on one project, opened with --project or the app's: the folder is made with cli new or the app." },
  check: { tool: "describe_circuit", flags: {} },
  sim: { tool: "run_sim", flags: { "post-layout": "postLayout", pex: "pexMode", raw: { why: "run_sim returns the measurements and figures as JSON and keeps the waveforms for read_waveform; a raw file is for scripts (the Python package) reading the CLI's output." } } },
  verify: { tool: "run_specs_matrix", flags: {} },
  signoff: { tool: "signoff", flags: { check: "checks", die: "dieUm", timeout: "timeoutMinutes", "no-cache": "cache", macro: { tool: "signoff_macro", arg: "cell" } } },
  density: { tool: "check_density", flags: { die: "dieUm", fill: { tool: "add_fill" }, save: { tool: "add_fill", arg: "save" }, out: { tool: "export_design", arg: "outDir" } } },
  export: {
    tool: "export_design",
    flags: {
      format: "format",
      out: "outDir",
      shuttle: { tool: "build_tapeout_bundle", arg: "shuttle" },
      unpack: { why: "build_tapeout_bundle writes the bundle's ZIP and lists its files, the shuttle's submission among them; the folder a shuttle's repository takes is the ZIP unpacked." },
      signoff: { tool: "build_tapeout_bundle", arg: "signoff" },
      timeout: { tool: "signoff", arg: "timeoutMinutes" },
      "no-cache": { tool: "signoff", arg: "cache" },
      top: { tool: "build_tapeout_bundle", arg: "top" },
      title: { tool: "build_tapeout_bundle", arg: "title" },
      author: { tool: "build_tapeout_bundle", arg: "author" },
      description: { tool: "build_tapeout_bundle", arg: "description" },
      uses: { tool: "build_tapeout_bundle", arg: "uses" },
      clock: { tool: "build_tapeout_bundle", arg: "clockMHz" },
      util: "utilization",
      die: "dieUm",
    },
  },
  migrate: { tool: "migrate_pdk", flags: { out: { why: "migrate_pdk keeps the migrated project as an experiment (mode experiment) or applies it to the project (mode apply); the CLI writes a new folder instead." }, "no-scale-voltages": "scaleVoltages", "keep-widths": "keepWidths" } },
  "import-gds": { tool: "import_gds", flags: { project: { why: "The server's project is the one it was started on." } } },
  "import-xschem": { tool: "import_xschem", flags: { pdk: { why: "The server's project has its package; a new project is made with cli new or the app." } } },
  padring: { tool: "pad_ring", flags: { die: "dieWidthUm", "no-seal": "sealRing", "no-cache": { tool: "signoff", arg: "cache" }, out: { tool: "export_design", arg: "outDir" }, remove: "op" } },
  harness: { tool: "harness", flags: { "no-cache": { tool: "signoff", arg: "cache" }, out: { tool: "export_design", arg: "outDir" }, remove: "op" } },
  place: {
    tool: "patch_layout",
    flags: {
      child: { op: "place_cell", field: "cell" },
      at: { op: "place_cell", field: "at" },
      id: { op: "place_cell", field: "id" },
      rot: { op: "place_cell", field: "rot" },
      mirror: { op: "place_cell", field: "mirror" },
      nets: { op: "place_cell", field: "placementNets" },
      array: { op: "array_placement", field: "rows" },
      pitch: { op: "array_placement", field: "pitchUm" },
      names: { op: "array_placement", field: "namePattern" },
      delete: { op: "remove_placement", field: "ref" },
    },
  },
  route: { tool: "patch_layout", flags: { nets: { op: "route_open", field: "nets" }, layers: { op: "route_open", field: "layers" } } },
  "diff-layout": { tool: "layout_experiment", flags: { "include-fill": { why: "layout_experiment's compare diffs each variant against the live layout as an agent works; the CLI diffs two project folders on disk." }, svg: { tool: "render_view_svg" } } },
  em: { tool: "em_extract", flags: { fstart: "fStartGhz", fstop: "fStopGhz", out: "outDir", "export-only": "exportOnly", "no-substrate-c": "substrateC", insert: "insertInto", connect: "connections" } },
  rf: {
    tool: "rf_layout",
    flags: {
      inner: "innerDiameterUm",
      width: "widthUm",
      spacing: "spacingUm",
      "guard-ring": "guardRing",
      line: "lineKind",
      length: "lengthUm",
      gap: "gapUm",
      "via-fence": "viaFence",
      freq: "freqGhz",
      "probe-frame": "action",
      "signals-w": "signalsW",
      "signals-e": "signalsE",
    },
  },
  addons: { why: "Add-ons are installed into this computer's cache, not a project: Help → Add-ons in the app, or the CLI." },
  script: { why: "A Tcl script runs Magic's commands over files on disk; an agent edits the layout with patch_layout and edit_layout, checked at every step." },
  "import-macro": { tool: "import_hardened_macro", flags: { ground: "parentGround" } },
  harden: { tool: "harden_digital_block", flags: { clock: "clockMHz", util: "utilization", "max-layer": "maxLayer", "no-eco": "eco", "isolate-ground": "isolateGround", "dnwell-tie": "dnwellTie", ground: "parentGround", out: "outDir" } },
  view: {
    tool: "patch_schematic",
    flags: {
      add: { op: "set_view", field: "kind" },
      from: { op: "set_view", field: "code" },
      id: { op: "set_view", field: "id" },
      name: { op: "set_view", field: "name" },
      subckt: { op: "set_view", field: "subckt" },
      macro: { op: "set_view", field: "macro" },
      delete: { op: "remove_view", field: "id" },
    },
  },
  pins: { tool: "pin_versions", flags: { freeze: "action", clear: "action" } },
  pcells: { tool: "pcells", flags: {} },
  pdk: {
    why: "pdk check reads a package's files before it is installed; get_pdk_devices lists an installed package's devices. pdk import writes a new package folder from the foundry's files, a one-off step before any project uses it, while the server works on one project with its installed package.",
  },
  plugins: { tool: "plugins", flags: { marketplace: "marketplace", offline: "offline" } },
  plugin: {
    tool: "plugins",
    flags: {
      devices: { why: "plugin test lays out and simulates every device of a plug-in's PDKs, minutes of work its author runs in CI (the marketplace's workflow); an agent checks a plug-in with plugins action=check." },
      "no-sim": { why: "A flag of plugin test, which an agent does not run (see devices)." },
    },
  },
};

const schemaOf = (tool: string) => (TOOL_SCHEMAS as Record<string, { description: string; inputSchema: { properties?: Record<string, { items?: { properties?: Record<string, unknown> } }> } }>)[tool];
const argsOf = (tool: string) => new Set(Object.keys(schemaOf(tool)?.inputSchema.properties ?? {}));

test("every CLI command is decided: an MCP tool that does its work, or why an agent has none", () => {
  assert.deepEqual([...COMMAND_FLAGS.keys()].filter((c) => !PARITY[c]), [], "a CLI command with no decision: add it to PARITY");
  assert.deepEqual(Object.keys(PARITY).filter((c) => !COMMAND_FLAGS.has(c)), [], "a decision for a command the CLI no longer has");
  for (const [cmd, d] of Object.entries(PARITY)) {
    if ("why" in d) assert.ok(d.why.length > 20, cmd);
    else assert.ok(schemaOf(d.tool), `${cmd}: no MCP tool ${d.tool}`);
  }
});

test("every flag of every CLI command is decided, and every argument it names is in the tool's schema", () => {
  const problems: string[] = [];
  for (const [cmd, flags] of COMMAND_FLAGS) {
    const d = PARITY[cmd];
    if (!d || "why" in d) continue;
    const args = argsOf(d.tool);
    for (const flag of Object.keys(d.flags)) if (!flags.has(flag)) problems.push(`${cmd}: --${flag} is decided but the CLI does not take it`);
    for (const flag of flags) {
      if (EVERY.has(flag)) continue;
      const how: Decision | undefined = d.flags[flag] ?? (args.has(flag) ? flag : undefined);
      if (how === undefined) {
        problems.push(`${cmd} --${flag}: no MCP argument of ${d.tool} is named so; decide it in PARITY`);
        continue;
      }
      if (typeof how === "string") {
        if (!args.has(how)) problems.push(`${cmd} --${flag}: ${d.tool} has no argument ${how}`);
      } else if ("why" in how) {
        if (how.why.length < 20) problems.push(`${cmd} --${flag}: say why`);
      } else if ("op" in how) {
        const ops = schemaOf(d.tool).inputSchema.properties?.ops?.items?.properties ?? {};
        if (!new RegExp(`\\b${how.op}\\b`).test(schemaOf(d.tool).description)) problems.push(`${cmd} --${flag}: ${d.tool} describes no op ${how.op}`);
        if (!(how.field in ops)) problems.push(`${cmd} --${flag}: ${d.tool}'s ops take no field ${how.field}`);
      } else {
        if (!schemaOf(how.tool)) problems.push(`${cmd} --${flag}: no MCP tool ${how.tool}`);
        else if (how.arg && !argsOf(how.tool).has(how.arg)) problems.push(`${cmd} --${flag}: ${how.tool} has no argument ${how.arg}`);
      }
    }
  }
  assert.deepEqual(problems, []);
});
