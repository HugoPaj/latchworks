# PDK package format (`latchworks.pdk/0`)

A PDK package is a folder. Everything the app knows about a process comes from it;
the editor, the design checks and the simulator layer never name a PDK, a device or
a model file. Adding a PDK means adding a folder, not changing code.

The three packages in [`pdks/`](../pdks) are real: the app ships with all three and the
tests simulate with each of them on Windows, macOS and Linux.

## Folder layout

```
sky130/
  pdk.json              manifest, supplies, devices, simulator setup, check rules, sources
  sources.lock.json     SHA-256 of every file the package downloads
```

Licences and acknowledgements shown in the app's About dialog come from `manifest`.
Symbols are not in the package yet: the editor draws one NMOS and one PMOS symbol from
each device's `kind`.

Installed data lives outside the package, in the app's data folder, keyed by PDK id
and version so two versions can coexist and a project can pin one:

```
<data>/pdks/sky130/2026.11.20-1/
  models/               SPICE model files, laid out exactly as upstream ships them
  src/                  sources for simulator plug-ins (Verilog-A), if any
  plugins/win32-x64/    compiled plug-ins, one folder per OS and CPU
  plugins/darwin-arm64/
  plugins/linux-x64/
```

In development `tools/setup.ts` fills that folder from `sources`. `tools/bundle.ts`
then copies `pdk.json`, the model files and the plug-in for the platform being built
into the installer (`resources/pdks/<id>/pdk.json`, `resources/pdk-data/<id>/models`,
`resources/pdk-data/<id>/plugins/<plugin>.osdi`), so the installed app needs no
download and users never compile anything. The three packages add about 12 MB.

## `pdk.json`, section by section

SKY130 is the worked example. The complete file is [`pdks/sky130/pdk.json`](../pdks/sky130/pdk.json).

### Identity and picker text

```json
{
  "format": "latchworks.pdk/0",
  "id": "sky130",
  "version": "2026.11.20",
  "manifest": {
    "name": "SKY130",
    "foundry": "SkyWater Technology",
    "node": "130 nm CMOS",
    "licence": "Apache-2.0",
    "upstream": "https://github.com/fossi-foundation/open-pdks (sky130A, ciel build 2fdf40d5)",
    "summary": "The most widely used open PDK. Almost every tutorial, course and example design uses it, so it is the easiest place to start.",
    "goodFor": ["Learning and following tutorials", "Digital and analog design at 1.8 V", "Tiny Tapeout projects"],
    "tapeout": {
      "possible": true,
      "note": "Yes. Cheapest through Tiny Tapeout; full-size projects through ChipFoundry.",
      "shuttles": [
        { "name": "Tiny Tapeout (SKY130 runs)", "url": "https://tinytapeout.com/runs" },
        { "name": "ChipFoundry chipIgnite", "url": "https://chipfoundry.io/" }
      ]
    }
  }
}
```

`summary`, `goodFor` and `tapeout` are what the PDK picker shows. Two optional fields:
`intents` (any of `"learning"`, `"tapeout"`, `"analog"`) marks the package as a good
match for the picker's "what do you want to do" buttons, and `acknowledgements` is a
list of credits that a model licence asks for (IHP uses it for the PSP model). A teaching-only PDK
sets `tapeout.possible` to `false` and the picker labels it "cannot be manufactured".
`version` is recorded in every project file.

### Supplies

```json
"supplies": {
  "core": { "label": "1.8 V core", "nominal": 1.8, "max": 1.95 },
  "io":   { "label": "3.3 V / 5 V I/O", "nominal": 3.3, "max": 5.5 }
},
"defaultSupply": "core"
```

Circuits refer to supplies by role (`{ "supply": "default" }`), never by voltage. That
is why the same NAND2 file runs at 1.8 V, 3.3 V and 1.2 V. `max` feeds the
over-voltage check.

### Devices

```json
"defaultDevices": { "nmos": "nfet_01v8", "pmos": "pfet_01v8" },
"devices": [
  {
    "id": "nfet_01v8",
    "kind": "nmos",
    "label": "NMOS 1.8 V",
    "description": "Standard 1.8 V n-channel transistor.",
    "supply": "core",
    "pins": [
      { "name": "d", "role": "drain" }, { "name": "g", "role": "gate" },
      { "name": "s", "role": "source" }, { "name": "b", "role": "bulk" }
    ],
    "params": {
      "w":  { "label": "Width",  "unit": "um", "default": 1,    "min": 0.42, "max": 100, "step": 0.01 },
      "l":  { "label": "Length", "unit": "um", "default": 0.15, "min": 0.15, "max": 100, "step": 0.01 },
      "nf": { "label": "Fingers", "unit": "", "default": 1, "min": 1, "max": 64, "step": 1, "integer": true },
      "m":  { "label": "Multiplier", "unit": "", "default": 1, "min": 1, "max": 1000, "step": 1, "integer": true }
    },
    "spice": "X{name} {pin.d} {pin.g} {pin.s} {pin.b} sky130_fd_pr__nfet_01v8 L={l} W={w} nf={nf} ad={int((nf+1)/2)*w/nf*0.29} as={int((nf+2)/2)*w/nf*0.29} pd={2*int((nf+1)/2)*(w/nf+0.29)} ps={2*int((nf+2)/2)*(w/nf+0.29)} nrd={0.29/w} nrs={0.29/w} sa=0 sb=0 sd=0 mult={m} m={m}",
    "ratings": { "vgsMax": 1.95, "vdsMax": 1.95 }
  }
]
```

- `defaultDevices` lets a circuit say "an NMOS" and get the right one for each PDK.
  It is also the device map used when a project switches PDK.
- `params` drive the side panel: label, unit, default, limits, step. A value outside
  the limits is rejected with a sentence, not a simulator error.
- `spice` is the only place a SPICE line is written. `{name}` is the instance name,
  `{pin.x}` a net, and anything else is arithmetic over the parameters (`int`, `min`,
  `max`, `floor`, `ceil`, `abs`; no other access). Unit conventions live here too:
  SKY130 takes bare microns, GF180MCU and IHP take `{w}u`.
- `symbol` (Phase 2) will point at an SVG in `symbols/` with pin anchor points.

### Simulator setup

```json
"simulator": {
  "ngspice": {
    "minVersion": 42,
    "init": ["set ngbehavior=hsa", "set skywaterpdk", "set ng_nomodcheck"],
    "plugins": [],
    "corners": {
      "tt": { "label": "Typical", "lines": [
        ".param mc_mm_switch=0 mc_pr_switch=0",
        ".option scale=1.0u",
        ".include \"{models}/sky130A/libs.tech/ngspice/parameters/lod.spice\"",
        ".param lv_dlc_rotweak=0 sky130_fd_pr__nfet_01v8__dlc_rotweak=0 sky130_fd_pr__pfet_01v8__dlc_rotweak=0",
        ".include \"{models}/sky130A/libs.ref/sky130_fd_pr/spice/sky130_fd_pr__nfet_01v8__tt.pm3.spice\"",
        "..."
      ] },
      "ff": { "label": "Fast", "lines": ["..."] }
    },
    "defaultCorner": "tt",
    "temperature": { "default": 27, "min": -40, "max": 125 }
  }
}
```

- `init` is written to a per-run `.spiceinit`, so settings that must exist before the
  netlist is parsed are always there, and no init file from the user's machine leaks in.
- `corners` are the dropdown. `{models}` becomes the absolute path of the installed
  model folder, so include paths cannot silently miss.
- A corner is a list of netlist lines, so a package can include exactly the files its
  listed devices need. SKY130 does: upstream's `sky130.lib.spice` pulls in every device
  of the process and takes 10 to 24 s to load; including only the 1.8 V transistor files
  gives the same waveforms in under 0.1 s and shrinks the package from 52 MB to 9.4 MB.
  When a package lists more devices, their files are added to these lines.
- `plugins` lists simulator plug-ins. IHP SG13G2 has one:

```json
"plugins": [
  { "id": "psp103", "kind": "osdi", "source": "verilog-a/psp103/psp103.va",
    "compilerArgs": ["-D__NGSPICE__", "--target_cpu", "generic"] }
]
```

  The runner adds `osdi '<data>/plugins/<os>-<cpu>/psp103.osdi'` to the init file. A
  plug-in is a native shared library, so there is one build per OS and CPU.
- `monteCarlo` (optional) declares that the bundled models describe manufacturing
  variation and how to switch it on. Leave it out when they do not: the Monte Carlo tab
  then says so in plain language instead of offering a run that would fail.

```json
"monteCarlo": {
  "varies": "transistor mismatch (threshold voltage and current factor), at the selected corner",
  "replace": [["mc_mm_switch=0", "mc_mm_switch=1"]]
}
```

  `varies` is shown to the user. `replace` is a list of text substitutions applied to
  the selected corner's lines (SKY130 flips its mismatch switch this way); `lines`
  replaces the corner's lines altogether (GF180MCU and IHP SG13G2 select their
  statistical model libraries this way). Each run gets `.options seed=<n>`, so a run
  can be reproduced.

### Design-check rules

```json
"rules": {
  "bulk": {
    "nmos": { "mustConnectTo": "ground", "fix": "Connect the bulk (B) pin of this NMOS to ground." },
    "pmos": { "mustConnectTo": "supply", "fix": "Connect the bulk (B) pin of this PMOS to the supply (VDD)." }
  }
}
```

Checks read rules plus `supplies[].max` and `devices[].ratings`. Each rule carries its
own fix text. Phase 2 extends this section (for example isolated-well devices where
the bulk may follow the source).

### Sources

```json
"sources": [
  { "type": "tar.zst",
    "url": "https://github.com/fossi-foundation/ciel-releases/releases/download/sky130-2fdf40d5.../common.tar.zst",
    "include": ["sky130A/libs.tech/ngspice/parameters/lod.spice"], "dest": "models" },
  { "type": "tar.zst",
    "url": ".../sky130_fd_pr.tar.zst",
    "include": ["sky130A/libs.ref/sky130_fd_pr/spice/sky130_fd_pr__nfet_01v8__tt.pm3.spice", "..."], "dest": "models" }
]
```

Where the model files come from, pinned to an immutable upstream revision and to a
SHA-256 in `sources.lock.json`. A download that does not match is refused. `include`
entries are path prefixes inside the archive.

### xschem export

```json
"xschem": {
  "cornerCode": ".lib $::SKYWATER_MODELS/sky130.lib.spice {corner}",
  "devices": {
    "nfet_01v8": { "symbol": "sky130_fd_pr/nfet_01v8.sym",
                   "attrs": "L={l} W={w} nf={nf} mult={m} ... model=nfet_01v8 spiceprefix=X" }
  }
}
```

Which symbol of the PDK's own xschem library stands for each device, the attribute
text to give it (same `{expression}` syntax as the SPICE line), and the model-include
line to put in the exported schematic's code block.

## What differs between the three packages

| | SKY130 | GF180MCU | IHP SG13G2 |
|---|---|---|---|
| Core supply | 1.8 V | 3.3 V | 1.2 V |
| Default devices | `sky130_fd_pr__nfet_01v8` / `pfet_01v8` | `nfet_03v3` / `pfet_03v3` | `sg13_lv_nmos` / `sg13_lv_pmos` |
| Size units on the SPICE line | bare microns (library sets `scale`) | metres with `u` | metres with `u` |
| Typical corner | `.include` of the 1.8 V transistor files | `.include design.spice` + `.lib sm141064.spice typical` | `.lib cornerMOSlv.lib mos_tt` |
| Init commands | `ngbehavior=hsa`, `skywaterpdk`, `ng_nomodcheck` | `ngbehavior=hsa`, `ng_nomodcheck` | none |
| Plug-ins | none (BSIM4 is built in) | none (BSIM4 is built in) | `psp103.osdi` |
| Installed size | 9.4 MB (five corners) | 0.8 MB | 0.2 MB + plug-in |

## Not in the format yet

- Symbols and pin geometry: the editor draws generic MOSFET symbols from `kind`.
- Devices beyond the two core MOSFETs: high-voltage MOSFETs, resistors, capacitors,
  diodes, IHP's HBTs. The format handles them; the packages do not list them yet. IHP
  needs five more plug-ins for those (`psp103_nqs`, `r3_cmc`, `mosvar`, `cap_cmomi`,
  `cap_cmomf`).
- Check rules beyond bulk connection, voltage ratings and parameter limits (for example
  isolated-well devices whose bulk may follow the source).
