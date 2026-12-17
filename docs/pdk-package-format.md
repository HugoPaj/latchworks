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
  symbols/              optional device symbols: <name>.json, or an xschem <name>.sym
```

Licences and acknowledgements shown in the app's About dialog come from `manifest`.
A device draws the package's own symbol when it names one (`symbol`, see Symbols below);
otherwise the editor draws a generic symbol from its `kind`.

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

## Starting a package from the foundry's files

`pdk import` writes a first package from the files most open PDKs already ship:

```
node tools/cli.ts pdk import mypdk --lyt <pdk>/libs.tech/klayout/tech/<pdk>.lyt \
  --symbols <pdk>/libs.tech/xschem/<lib>_pr --models <pdk>/libs.tech/ngspice/models --supply 1.2
```

(`latchworks cli pdk import …` in the installed app.) What it reads:

- **KLayout's `.lyp`** (and the `.lyt` and `.map` beside it, or `--lyp`, `--map`): each layer's
  name and GDS layer and datatype, and the grid. The layout layers (`DIFF`, `POLY`, `CONT`,
  `MET1` …) are found from the technology's connectivity, bottom up, else from the layers' names.
  Poly and the metals get their pin and label purposes.
- **The xschem symbol folder**: one device per symbol of a device type (`nmos`, `pmos`,
  `resistor`, `capacitor`, `inductor`, `diode`, `npn`, `pnp`). The device takes the template's
  `model` as its id. Its pins and their roles come from the symbol (and the model's subcircuit),
  its parameters from the template, and its `spice` line from the symbol's `format`. The symbol
  is copied to `symbols/`, and the xschem export section is written.
- **The SPICE model folder**: the corners come from the corner library (a file of `.lib` sections
  such as `mos_tt`, `res_typ`, `bcs`, `wcs`) that reads the default NMOS's model. Every other
  corner library a device needs becomes a model set. The files are copied to `data/models/`, so
  the package simulates on its own once the compiled models it lists are built.

It then says what it filled and what is left for you, and runs `pdk check` on the folder. Until
you write what is left, the command exits 1:

- the manifest's foundry, node, licence, upstream and summary;
- `layout.rules` and `layout.unit`;
- `layout.devices` (how each device is drawn) and `layout.signoff` (the decks);
- each transistor's ratings (the core supply's maximum until you set them);
- the temperature range (−40 to 125 °C until you set it);
- the OSDI plug-ins of the models ngspice has not built in.

Read each imported device before you use it. A symbol whose `format` is a Tcl expression gets a
plain SPICE line with a note. Pins keep the foundry's names, so a resistor's may be `p`, `m`,
`bn`. `--force` writes over a package already in the folder; a project folder is refused.
`test/pdk-import.test.ts` imports IHP SG13G2's own files and lists every way the result differs
from [`pdks/ihp-sg13g2`](../pdks/ihp-sg13g2/pdk.json).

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

`summary`, `goodFor` and `tapeout` are what the PDK picker shows. `logo` (optional) is the
foundry's logo as an SVG document in a string, at most 16 KB; the picker shows it beside the
process and draws it as an image, so scripts in it never run. Two more optional fields:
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
over-voltage check. An optional `min` states the lowest voltage the supply is specified
for; spec runs use `min`, `nominal` and `max` as the low, nominal and high supply, taking
10 % under nominal when `min` is left out.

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
  It is also the device map used when a project switches PDK. Optional roles beyond
  `nmos`/`pmos`: `varactor` names a differential MOS varactor (a `capacitor` with `plus`
  and `minus` gate pins and a `bulk` tuning well, and no `simNote`); the LC VCO starter puts
  it across its tank with the well on a tuning source, and keeps an ideal capacitor when the
  package names none.
- `params` drive the side panel: label, unit, default, limits, step. A value outside
  the limits is rejected with a sentence, not a simulator error.
- `spice` is the only place a SPICE line is written. `{name}` is the instance name,
  `{pin.x}` a net, and anything else is arithmetic over the parameters (`int`, `min`,
  `max`, `floor`, `ceil`, `abs`; no other access). Unit conventions live here too:
  SKY130 takes bare microns, GF180MCU and IHP take `{w}u`. `{w|p2}` writes a value with two
  decimals and the point as `p` (0.35 becomes `0p35`), for a model named by its size (SKY130's
  `lvs` line for `res_high_po`: `sky130_fd_pr__res_high_po_{w|p2}`). `{spiral}` (an inductor
  with `layout.devices.<id>.spiral`) is the name of the model of its drawn coil at the
  instance's size: the netlist writes that subcircuit (`<name> p n sub`, the RF extraction of
  the coil, `core/layout-inductor.ts` `inductorModel`) once per size.
- `multiplierCopies: true` for a device whose models ignore `m` (IHP's HBTs hard-code `m=1` in
  their subcircuit; its `sg13_hv_svaricap` has no `m`): the netlist writes `m` copies
  (`X<name>`, `X<name>__2`, …) at `m=1` instead of one line. The `op` entry's `perCopy` lists
  the quantities to sum over the copies (`ic`, `ib`, `gm`), each read from its own copy's
  element, so a Monte Carlo run's per-copy spread shows; the rest are the first copy's. A device
  whose subcircuit scales by a parameter of its own passes `m` only there (SKY130's varactors:
  `vm={m}`, not also `m={m}`, which would count it twice).
- A BSIM4 transistor's diffusion terms describe the whole instance. With `nf` fingers of
  `w/nf` and stripes of length `L` from gate to contact (0.29 µm in SKY130, 0.18 µm in
  GF180MCU), there are `int((nf+1)/2)` drain and `int((nf+2)/2)` source stripes, so
  `ad = int((nf+1)/2)·(w/nf)·L` and `pd = 2·int((nf+1)/2)·(w/nf + L)` (and the same for the
  source). `nrd = nrs = L/w` for every `nf`. BSIM4 adds `RSH·NRD` and `RSH·NRS` once per
  instance, without dividing by `nf`, and each finger's gate edge has its own path of
  `L/(w/nf)` squares, so the `nf` edges in parallel give `L/w`. BSIM4's own finger geometry
  (`rgeomod=1`) gives the same resistance. `sa=0 sb=0 sd=0` turns off BSIM4's
  length-of-diffusion stress, so the models behave as they were extracted until a layout
  gives real values. `test/unit.test.ts` checks these terms against each other for every
  `nf`, and `test/oppoint-engine.test.ts` checks the resistance in ngspice. A model that
  works its areas out itself, such as PSP103 behind IHP's `sg13_lv_nmos`, which uses `w`
  and `ng`, takes none of these terms.
- `lvs` (optional) replaces `spice` in the schematic netlist the LVS decks read, when the
  deck extracts the device in another form than the model takes it (SKY130 diodes come
  out of Magic as subcircuits with `area` in µm² and `perim` in µm; the GF180MCU
  resistors are read by its KLayout deck as `R` elements with `W`, `L` and `PAR`).
- `symbol` (optional) names the package's symbol for the device, a key of `symbols` (see
  Symbols). Left out, the device is drawn from its `kind`.

#### Kinds of device

`kind` is one of `nmos`, `pmos`, `resistor`, `capacitor`, `inductor`, `diode`, `npn`, `pnp`. It picks
the symbol and the checks that apply; it says nothing about the models. Each pin has a
`role`, and the role (not the pin's name) decides where the pin sits on the symbol:

| `kind` | Roles it must have | Optional role |
|---|---|---|
| `nmos`, `pmos` | `drain`, `gate`, `source`, `bulk` | |
| `resistor`, `capacitor` | `plus`, `minus` | `substrate` (the well or substrate under it) |
| `inductor` | `plus`, `minus` | `substrate` (the substrate under the coil, where its shunts end), `centretap` (a centre-tapped coil's tap) |
| `diode` | `anode`, `cathode` | `substrate` (the third terminal of an ESD diode pair: its far rail) |
| `npn`, `pnp` | `collector`, `base`, `emitter` | `substrate` |

A resistor that is a 3-terminal subcircuit and one that is a plain 2-terminal model are
both `resistor`; the first lists a `substrate` pin and gets a symbol with a third lead.

Further fields, all optional except where noted:

```json
{
  "id": "res_xhigh_po",
  "kind": "resistor",
  "pins": [ { "name": "p", "role": "plus" }, { "name": "n", "role": "minus" }, { "name": "b", "role": "substrate" } ],
  "params": {
    "w": { "label": "Width", "unit": "um", "default": 0.35, "choices": [0.35, 0.69, 1.41, 2.85, 5.73] },
    "l": { "label": "Length", "unit": "um", "default": 3.5, "min": 0.5, "max": 2000, "step": 0.01 },
    "m": { "label": "Multiplier", "unit": "", "default": 1, "min": 1, "max": 1000, "step": 1, "integer": true }
  },
  "spice": "X{name} {pin.p} {pin.n} {pin.b} sky130_fd_pr__res_xhigh_po w={w} l={l} mult={m} m={m}",
  "ratings": { "vMax": 5.5 },
  "models": ["nonfet"],
  "display": "{w}/{l}"
}
```

- `choices` on a parameter: the models exist only at these values. The side panel shows
  a list instead of a number field, and any other value is refused with the list.
- `withheld` on a parameter: `{ "values": [...], "reason": "..." }`, values the models exist at
  that the package does not offer (not in `choices`), and why in a sentence. A part with one
  simulates: it is a warning in the checks and a `* Warning:` comment in the netlist, saying it
  cannot be laid out as drawn, why, and the values that can (`withheldValueWarning` in
  `core/device-offer.ts`). It stays an error for the layout: the generator draws the device as a
  placeholder with a note, the sign-off coverage note and the tapeout precheck fail on it. The
  properties panel offers only the other values, and an agent edit to one is refused.
- `sizePairs` on a device: `{ "params": ["w", "l"], "pairs": [[w, l], ...], "reason": "..." }`,
  when the models exist only at some combinations of two parameters' `choices` (a binned model
  with no fit between its bins, such as SKY130's native transistors). Every pair's values must be
  in the parameters' `choices`, and the defaults must be one of the pairs. Another combination is
  an error in the checks that stops the simulation (`sizePairProblem` in `core/device-offer.ts`),
  an agent edit to one comes back with a warning listing the pairs, and the properties panel moves
  the other size to the nearest pair when one is changed (`fitSizePair`).
- `ratings`: transistors give `vgsMax` and `vdsMax`; every other device gives `vMax`, the
  highest voltage between any two of its pins (a bipolar's substrate pin aside: its isolation
  junction is rated far above BVceo). The over-voltage check uses the largest. A bipolar with a
  `substrate` pin may give `vSubMax`, the isolation junction's reverse rating (an NPN's collector,
  a PNP's base, to the substrate; default: the package's highest supply `max`); the analog lint
  checks it (`soa-dc-vsub`, `soa-tran-vsub`) and flags that junction forward-biased
  (`soa-dc-sub-fwd`).
- `mismatch` (optional, transistors): `{ "avt": <mV·µm>, "measured": "<how>" }`, the
  Pelgrom threshold-mismatch coefficient measured from the package's own mismatch models.
  Do not type it in: `node tools/measure-avt.ts <id> --write` (run by `npm run setup`)
  writes it. It runs a Monte Carlo (the package's `mismatch` mode) of 1000 diode-connected copies at 100 nA·W/L and three
  sizes (about 1, 4 and 16 µm²), takes σ(Vgs) across the copies of one run (a global process
  draw moves them all together, so it drops out) and keeps σ·√(W·L) when it scales as
  Pelgrom says (within a factor 1.5 across the sizes); a device whose models carry no
  mismatch, or do not scale, gets none. The mismatch contribution analysis (Verify →
  Sensitivity) uses it and says it was measured; without it, it estimates about 1 mV·µm per
  nm of gate oxide and says that instead. `test/mismatch-avt-engine.test.ts` checks the
  stored values against a run with other random draws.
- `noise` (optional, transistors and resistors): the device's noise, measured with ngspice
  `.noise` from the package's own models, which the oscillator phase noise injects into the
  transient (`core/device-noise.ts`). Do not type it in: `node tools/measure-noise.ts [pdk-id]
  --write` writes it (`--json` prints it; it exits 1 when a stored value is stale). Values are
  at `celsius` and scaled to the run's temperature.
  - MOS: `{ "kind": "mos", "lengths": [{ "l", "j", "th", "fl" }], "ef", "celsius", "measured" }`.
    Per channel length (the default L × 1, 2, 4, 10 and 30, or the length `choices`), the drain
    current per µm of width `j` (A/µm) at 12 gate voltages with Vds = Vdd/2, the white drain noise
    `th` (A²/Hz per µm) and the 1/f noise at 1 Hz `fl` (A²/Hz per µm, falling as 1/f^`ef`).
    Between lengths and currents the tables are read log-log; below the smallest current the
    noise falls as j (white) and j² (1/f). A transistor without `noise` uses a generic
    long-channel model, which the run reports as assumed.
  - Bipolar: `{ "kind": "bjt", "flicker": { "kf", "af", "ef" }, "celsius", "measured" }`. Shot
    noise 2q·Ic and 2q·Ib needs no data; `flicker` is the base 1/f noise kf·Ib^af / f^ef, absent when the
    models have none.
  - Resistor: `{ "kind": "resistor", "resistance": { "rsh", "rc", "dw" }, "celsius", "measured" }`,
    so R·(w − dw) = rsh·l + rc gives each instance's 4kT/R. `widths: [{ "w", "rsh", "rc" }]` holds
    an offered width that fit misses by more than 1 % (models binned by width: SKY130's 0.35 and
    0.69 µm high-resistance poly), as R·w = rsh·l + rc at that width. A resistor without it is listed as
    left out. Sizing a resistor to a value (`core/passive-size.ts`: MCP `add_device` with `value`,
    `realize`) uses the same numbers.
- `capacitance` (optional, capacitors): the capacitance against size, measured with an ngspice
  AC analysis at 1 MHz from the package's own models. Do not type it in:
  `node tools/measure-capacitance.ts [pdk-id] --write` writes it on one line after `kind`
  (`--json` prints it; it exits 1 when a stored value is stale).
  `{ "areaFfPerUm2", "perimFfPerUm", "fixedFf", "multiplier", "tuning", "celsius", "measured" }`:
  C = (areaFfPerUm2·w·l + perimFfPerUm·2(w + l) + fixedFf)·m fF (w, l in µm, other parameters at
  their defaults, plus pin against every other pin on ground, 0 V bias), fitted at five sizes
  (`fixedFf` only when the constant earns its place). `multiplier: false` when m = 2 is not twice
  m = 1 in the models (sizing then keeps m = 1); `tuning` when the plus pin's DC bias, swept over
  ± the device's supply within its rating, moves C by more than 5 %: `{ "vMin", "vMax",
  "ratioAtVMin", "ratioAtVMax" }`, C at the ends relative to 0 V (a varactor; it is sized at 0 V
  and never picked by default). A capacitor whose sizes do not fit within 3 % gets none. Sizing a
  capacitor to a value needs it; `get_pdk_devices` and the properties panel show it
  (`passiveDensity` in `core/device-offer.ts`).
- `models`: the model sets (see Simulator setup) a netlist needs when it uses this
  device. Without it, the device must be covered by the corner's own lines.
- `display`: the text drawn beside the symbol, with `{param}` placeholders. Without it
  a device that has `w` and `l` shows `W/L`.

#### Operating point (`op`)

After an operating-point run the editor writes each device's region, currents and
voltages beside it, in the properties panel and in a table. What can be read from a
device, and from which simulator vectors, is declared here; the editor knows no model
or element name of any PDK. A device without `op` simply shows nothing.

```json
"op": {
  "element": "m.{x}.msky130_fd_pr__nfet_01v8",
  "values": {
    "id": "id", "vgs": "vgs", "vds": "vds", "vth": "vth", "vov": "vgs - vth",
    "vdsat": "vdsat", "gm": "gm", "gds": "gds", "gmb": "gmbs", "gm_id": "gm / id",
    "cgg": "cgg + cgso + cgdo + cgbo"
  }
}
```

- `element`: the simulator's name of the element that carries the device's values, in
  lower case. `{x}` stands for the device's own subcircuit instance with the blocks above
  it (`xm1`, or `xb1.xm1` for M1 inside block B1), so the template above becomes
  `m.xb1.xm1.msky130_fd_pr__nfet_01v8`. For a device whose `spice` line is a plain
  element rather than a subcircuit, write `"{element}"`: the editor fills in the element
  itself (`dd1`, or `d.xb1.dd1` inside a block).
- `elements`: for a device made of several elements, a map of alias to template. A
  parameter of one of them is written `<alias>_<parameter>`:
  `"elements": { "d1": "d.{x}.d1", "d2": "d.{x}.d2" }` with `"i": "d1_id + d2_id"`.
- `terminals`: device pin to the name of the subcircuit port it connects to, for devices
  whose current is only known at their terminals (process resistors):
  `"terminals": { "p": "r0", "n": "r1" }`. The current into pin `p` is then `i_p`. It is
  measured with the simulator's `.probe`, which works for devices drawn at the top level
  only; inside a block, quantities that need `i_<pin>` are left out.
- `values`: quantity to expression, in the order they are shown. An expression may use
  parameters of `element` by name (`id`, `gm`: whatever the model reports for
  `@element[name]`), `<alias>_<parameter>`, `v_<pin>` (the voltage on a pin), `i_<pin>`,
  numbers, `+ - * / ( )` and `abs`, `min`, `max`.
- `units` (optional): quantity to unit, where the name does not say it. Without it the
  first letter decides: `i…` A, `v…` V, `g…` S, `p…` W, `r…` Ω, `c…` F; `gm_id` is 1/V and
  `beta` has none.

Rules the editor relies on:

- **Report magnitudes in the device's own polarity.** BSIM and PSP already give a
  p-channel device's `vgs`, `vds`, `vth` and `id` as positive numbers when it conducts;
  the editor labels them `vsg`, `vsd` and `|vth|`. For a bipolar transistor write
  `"ic": "abs(ic)"` and `"vce": "v_e - v_c"` for a PNP.
- **MOSFETs** get a region when they report `vgs`, `vth`, `vds`, `vdsat` and `id` under
  exactly these names: below threshold it is *subthreshold* (1 nA or more) or *cutoff*;
  above, *triode* when `vds < vdsat`, otherwise *saturation*.
- **Only what the model reports, or what follows from it exactly.** `vov = vgs - vth`
  and `gm / id` are exact; an estimated quantity does not belong here. When a vector is
  missing from a result, or an expression is not a finite number at that bias, the
  quantity is left out and nothing is shown in its place.
- **`cgg` is the total gate capacitance**, intrinsic plus overlap, in farads. The editor
  derives `ft = gm / (2π cgg)` from it (and `ro`, `gain` from `gds`), the gm/ID assistant
  reads it at every point of its sweep, and without it their fT is an oxide estimate,
  marked as such. Models report the parts under different names: ngspice's BSIM4 gives
  the intrinsic `cgg` with the overlaps apart (`cgg + cgso + cgdo + cgbo`), PSP 103 its
  intrinsic `cgg` with `cgsol` and `cgdol` (`cgg + cgsol + cgdol`; its own `fug` is
  `gm / (2π` of that sum`)`). Every term scales with `m` as `gm` does, so fT does not.
  Bipolars declare no fT: `gm / (2π (Cπ + Cμ))` leaves out the emitter and collector
  resistances, which put it 50–60 % above the measured fT of a SiGe HBT; the RF assistant
  measures fT from h21 instead.
- Quantity names used by the editor for the short "key values" form: `id vgs vds gm`
  (MOSFET), `ic vbe vce` (bipolar), `v i` (resistor, diode), `v` (capacitor).

To find the names for a new package, run an operating point with `.save all` and
`.probe I(X1)` on one instance and read the vector names from the result, or ask the
simulator with `show <element>`. The engine tests (`test/oppoint-engine.test.ts`) then
check every device of the package: each declared quantity must be read, the drain
current must equal the current of the source feeding the device, and `gm` must equal
the slope of the drain current between two operating points.

Ideal resistors, capacitors, inductors and sources are plain SPICE elements and need no
declaration.

#### Symbols

A device that names a `symbol` is drawn with it everywhere: the schematic canvas, the SVG an
agent sees (`renderSchematicSvg`), the places of its name and size (`placeLabels`), the pin
positions wires join at (connectivity, and so the netlist) and xschem export. A symbol comes from
`symbols` in pdk.json, or from a file in the package's `symbols/` folder, `<name>.json` or an
xschem `<name>.sym`, which the loaders read in (`withSymbolFiles` in `core/pdk-node.ts`,
`with_symbol_files` in the desktop app's `sim/pdk.rs`); an entry in pdk.json wins over a file of
the same name. Units are the editor's: the 10-unit grid, a MOSFET 60 tall, y down.

```json
"symbols": {
  "res_box": {
    "shapes": [
      { "type": "rect", "x": -8, "y": -24, "w": 16, "h": 48 },
      { "type": "line", "x1": 0, "y1": -40, "x2": 0, "y2": -24 },
      { "type": "line", "x1": 0, "y1": 24, "x2": 0, "y2": 40 }
    ],
    "pins": [{ "name": "plus", "x": 0, "y": -40 }, { "name": "minus", "x": 0, "y": 40 }],
    "text": { "name": [14, -6], "value": [14, 7] }
  }
}
```

- `shapes`: `line`, `rect`, `circle`, `polygon` and `text`, as a custom block symbol's. Draw the
  leads too: the symbol is drawn as given.
- `pins`: each pin's anchor, where a wire ends, on the 10-unit grid. A pin is matched to the
  device's pin by its name, else by its role (`d` or `drain`), in either case.
- `text` (optional): where the instance name and the size line (`display`) are written. Without
  it they go beside the symbol, clear of its outline.
- `box` (optional): `[x1, y1, x2, y2]`, the outline used to select the part and keep labels off
  it; the shapes' and pins' extent when left out.

An xschem `.sym` is read as a symbol (`readXschemSymbol` in `core/model/pdk-symbol.ts`), so a
foundry's xschem library can be the package's symbol set: its lines, boxes, polygons and arcs are
the drawing, its pins (`B 5` boxes with `name=`) are anchored at their centres, `@name` is the name
slot and the first other `@` text (`@W / @L`) the size slot. Its other texts are left out. When that
`.sym` is the one `xschem.devices.<id>.symbol` names (the same file name), xschem export and import
put the device's pins where the symbol has them, unless `xschem.devices.<id>.pins` says otherwise.

A device whose symbol is missing, does not read, or has no pin for one of the device's pins is
drawn from its `kind`, so nothing breaks; `latchworks cli pdk check` reports each of these as an
error, a pin off the grid as an error, and a symbol pin the device lacks as a warning.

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
- `modelSets` (optional) holds the model files of everything else, read only by the
  circuits that need them:

```json
"modelSets": {
  "nfet_g5v0d10v5": { "lines": [".param sky130_fd_pr__nfet_g5v0d10v5__dlc_rotweak=0"],
                      "corners": { "tt": [".include \"{models}/.../sky130_fd_pr__nfet_g5v0d10v5__tt.pm3.spice\""], "ff": ["..."] } },
  "nonfet":         { "requires": ["pfet_01v8"], "lines": ["..."], "corners": { "tt": ["..."] } },
  "diode_11v0":     { "requires": ["nonfet", "nfet_g5v0d10v5", "pfet_g5v0d10v5"], "lines": ["..."] }
}
```

  A device names its sets in `models`. The netlister collects the sets of the devices
  in the circuit (blocks included), writes each once after the corner's lines, with the
  sets it `requires` first, then its `lines`, then its `corners[<corner>]` lines. A
  package with one fast model library does not need this; SKY130 does, because its
  resistor, capacitor, diode and bipolar models take about 0.7 s to read and its full
  library 7 s, and an inverter should not pay for either. In SKY130 even the two core
  transistors are sets, so a circuit of ideal parts reads no transistor models at all.
- `plugins` lists simulator plug-ins. IHP SG13G2 has one:

```json
"plugins": [
  { "id": "psp103", "kind": "osdi", "source": "verilog-a/psp103/psp103.va",
    "compilerArgs": ["-D__NGSPICE__", "--target_cpu", "generic"] }
]
```

  The runner adds `osdi '<data>/plugins/<os>-<cpu>/psp103.osdi'` to the init file. A
  plug-in is a native shared library, so there is one build per OS and CPU. IHP SG13G2
  has a second one, `r3_cmc`, for its polysilicon resistors.
- `monteCarlo` (optional) declares that the bundled models describe manufacturing
  variation and how to switch it on. Leave it out when they do not: the Monte Carlo tab
  then says so in plain language instead of offering a run that would fail. A run picks
  what varies (Simulate → Monte Carlo → Varies, `sim.mc.mode` in the cell file, `mc.mode`
  in the MCP `set_simulation` tool):
  - `both`: process and device mismatch. Each run draws one global process point (every
    device of a kind moves together) and each device its own mismatch.
  - `mismatch`: device mismatch only, usually at the selected corner. This is what the AVt
    measurement uses.
  - `process`: the global process draw only. Identical devices stay identical.

```json
"monteCarlo": {
  "varies": "process and device mismatch, or either alone",
  "defaultMode": "both",
  "modes": {
    "both": {
      "varies": "process and device mismatch, around the typical process (the corner is not used)",
      "lines": [".param sw_stat_global=1 sw_stat_mismatch=1", ".lib \"{models}/sm141064.spice\" statistical"]
    },
    "mismatch": {
      "varies": "device mismatch, at the selected corner",
      "corners": { "tt": [".lib \"{models}/cornerMOSlv.lib\" mos_tt_mismatch"], "ff": ["..."] },
      "deviceParams": { "sg13_lv_nmos": "mm_ok=1" }
    },
    "process": {
      "varies": "process, around the typical process (the corner is not used)",
      "lines": [".lib \"{models}/cornerMOSlv.lib\" mos_tt_stat"],
      "note": "What to know before using this mode."
    }
  }
}
```

  Each mode stands in for the corner's lines, in one of three ways:
  - `lines` replaces them. The run then draws around the package's `defaultCorner`, and the
    corner list does not apply.
  - `corners[<corner>]` replaces them per corner, after any `lines`. The run keeps the
    selected corner.
  - Neither: the corner's own lines are kept. `replace` (`[[from, to], ...]`, text
    substitutions) applies to whichever lines are used. SKY130 turns its mismatch switch on
    this way (`mc_mm_switch=0` → `1`).

  The other fields of a mode:
  - `varies`: shown with the setting.
  - `note`: shown under the setting.
  - `deviceParams`: text added to the instance line of each named device, including devices
    inside extracted (PEX) subcircuits. IHP SG13G2 adds `mm_ok=1`, without which its
    `*_mod_mismatch.lib` models draw no mismatch.

  A saved run without a mode uses `defaultMode`, else `both`. A package offering only some
  modes lists only those, and the settings check names them when a cell asks for another.
  A package with no `modes` (`{ "varies", "lines"?, "replace"? }`, the older form) has one
  setup that answers every mode. Each run gets `.options seed=<n>`, so a run can be
  reproduced.

  Every model set can have the same per-mode statistical lines (`lines`, `corners`,
  `replace`), so resistors, capacitors and bipolars vary as well:

```json
"modelSets": {
  "res": {
    "corners": { "tt": [".lib \"{models}/cornerRES.lib\" res_typ"], "ff": ["..."] },
    "monteCarlo": {
      "both":     { "lines": [".lib \"{models}/cornerRES.lib\" res_stat_mismatch"] },
      "mismatch": { "corners": { "tt": [".lib \"{models}/cornerRES.lib\" res_typ_mismatch"], "ff": ["..."] } },
      "process":  { "lines": [".lib \"{models}/cornerRES.lib\" res_stat"] }
    }
  }
}
```

  A set without lines for the run's mode reads its normal lines. A statistical section must
  stand in for the nominal one, never sit beside it: ngspice keeps the first `.subckt` of a
  name and ignores a redefinition, so a nominal library read beside the statistical one
  silently cancels the variation.

  What the bundled packages' foundry files offer, and how each mode reads them
  (`test/monte-carlo-engine.test.ts` checks every row on ngspice):

  | Package | Process | Mismatch | Notes |
  |---|---|---|---|
  | SKY130 | `parameters/critical.spice` + `montecarlo.spice` (upstream's `.lib mc`, with `mc_pr_switch=1`), plus each device's `__mismatch.corner.spice`. Covers MOS, resistors, MIM and bipolars, not the junction diodes. | The corner's lines with `mc_mm_switch=1`, at the selected corner. Covers MOS, poly resistors, MIM and bipolars. | The process models are binned only at the sizes the foundry characterized (for example `nfet_01v8` at L = 0.15, 0.18, 0.25, 0.5, 1, 2, 4, 8 or 20 µm, each with its own widths). Any other size fails with "could not find a valid modelname", so `defaultMode` is `mismatch` and process/both carry a `note`. `res_high_po` moves by 125 % per σ there (`res_high_po__var = 1.25·ic_res`). Reading the mc files adds about 4.7 s per run. |
  | GF180MCU | `statistical` (MOS), `res_statistical`, `mimcap_statistical`, `bjt_statistical` of `sm141064.spice`, with `sw_stat_global=1`. | `sw_stat_mismatch=1` at the selected corner. Covers MOS (`fets_mm`) and the vertical pnp (`mis_is`, `mis_bf`). | The npn, resistors and MIM have no mismatch models, and the diodes no statistics. The pnp mismatch is small (σ(Is) 0.077 % for 10 × 10 µm). |
  | IHP SG13G2 | `mos_tt_stat` (LV, HV), `res_stat`, `cap_typ_stat`, `hbt_typ_stat`, `dio_tt_stat`. | `mos_<corner>_mismatch`, `res_{typ,bcs,wcs}_mismatch`, `cap_*_mismatch`, `hbt_*_mismatch`, with `mm_ok=1` on the devices. | The foundry has no process-and-mismatch MOS, MIM or HBT section. `both` reads the `_stat` section's nominal parameters, the statistical parameter file and the mismatch model file, and takes the HBT `_var_mm` values from `hbt_typ_mismatch`. `dio_tt_stat` covers the Schottky diode only. The junction diodes have no statistics. |
- `mismatch` (optional, legacy) turns the device-mismatch models on for the AVt measurement
  in a package without `modes`: `{ "replace": [[from, to], ...] }`, text substitutions on the
  whole Monte Carlo netlist, model and device lines alike. A package with `modes` measures
  AVt in its `mismatch` mode instead.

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

### Layout (`layout`)

Everything physical about the process. With this section the layout workspace draws on the
PDK's real mask layers, checks the PDK's real rules, extracts with the PDK's parasitics and
can run the foundry's own decks. Without it a package still works: layouts use scalable
rules and generic layer numbers, and the app says they are not for a foundry.

The layout engine keeps its own layer names (`NWELL`, `DIFF`, `POLY`, `NIMP`, `PIMP`,
`CONT`, `MET1`, `VIA1`, `MET2`, `VIA2`, `MET3`, `MIM`, `RES`, `GUARD`, `DIODE`, `BJT`,
`BOUNDARY`); the package maps them onto the process. `MET1` is the first wiring layer
above the contact, whatever the foundry calls it (SKY130 maps it to `li1`, so `MET2` is
the foundry's metal 1).

```json
"layout": {
  "grid": 5,
  "unit": 90,
  "layers": {
    "DIFF": { "name": "diff", "gds": [65, 20] },
    "MET1": { "name": "li1", "gds": [67, 20], "pin": [67, 16], "label": [67, 5] },
    "BOUNDARY": { "name": "prBoundary", "gds": [235, 4] }
  },
  "tap": { "name": "tap", "gds": [65, 44] },
  "rules": {
    "width":   { "POLY": 150 },
    "spacing": { "POLY": 210 },
    "cut":     { "CONT": 170, "VIA1": 170, "VIA2": 150 },
    "enclosure": [
      { "inner": "CONT", "outer": ["DIFF", "POLY"], "value": 0, "note": "A contact must land on diffusion or poly" },
      { "inner": "CONT", "where": "DIFF", "except": "tap", "outer": ["DIFF"], "value": 40, "ends": 60, "note": "Diffusion must surround every contact (licon.5)" },
      { "inner": "CONT", "only": "tap", "outer": ["DIFF"], "value": 0, "ends": 120, "note": "A tie must reach past its contact (licon.7)" }
    ],
    "area": { "MET1": 56100 },
    "tapDistance": [
      { "tie": "well", "value": 15000, "note": "P-diffusion must be within 15 µm of an N-well tap (LU.3)" },
      { "tie": "substrate", "value": 15000, "note": "N-diffusion must be within 15 µm of a substrate tap (LU.2)" }
    ]
  },
  "derived": [
    { "name": "npc", "gds": [95, 20], "from": "CONT", "over": "POLY", "grow": 100, "merge": 270 }
  ],
  "devices": {
    "nfet_01v8":      { "signoff": true },
    "nfet_01v8_lvt":  { "layers": [{ "name": "lvtn", "gds": [125, 44], "grow": 180 }], "signoff": true },
    "pfet_g5v0d10v5": { "layers": [{ "name": "hvi", "gds": [75, 20], "grow": 180, "around": "cell" }], "wellSpacing": 2000, "signoff": true }
  },
  "parasitics": {
    "source": "sky130A Magic extraction deck, nominal corner",
    "layers": {
      "MET1": { "sheetRes": 12.8, "areaCap": 36.888, "fringeCap": 35.149, "couplingCap": 87.5 },
      "CONT": { "cutRes": 152 }
    },
    "junctionCap": 1040
  },
  "signoff": {
    "magic":   { "file": "sky130A/libs.tech/magic/sky130A.magicrc", "env": { "PDK_ROOT": "{tech}" }, "style": "drc(full)" },
    "klayout": { "file": "sky130A/libs.tech/klayout/drc/sky130A_mr.drc", "variables": { "input": "{gds}", "report": "{report}", "topcell": "{cell}" } },
    "netgen":  { "file": "sky130A/libs.tech/netgen/sky130A_setup.tcl" }
  }
}
```

All lengths are in nanometres and areas in nm².

| Key | Meaning |
|---|---|
| `grid` | Manufacturing grid. Every exported coordinate is a multiple of it. |
| `unit` | Routing unit: generated cells put wires, pads and gaps on multiples of it. Choose it so that two units hold a contact with its metal enclosure. |
| `layers` | Layout layer → mask layer: the foundry's name, `gds` `[layer, datatype]`, and optionally the `pin` and `label` purposes. A layout layer left out is not written (IHP has no N+ implant mask, so `NIMP` is left out there). |
| `tap` | The mask layer for well and substrate ties, when the process draws them on a layer of their own. |
| `rules.width`, `rules.spacing`, `rules.area` | Minimum width, spacing and area per layout layer. |
| `rules.cut` | Cut layers whose cuts must be exactly this size. Generated cells and the router draw them at that size. |
| `rules.enclosure` | `outer` must surround `inner` by `value`. `ends` is a larger value needed on two opposite sides. `where` limits the rule to cuts that land on that layer; `only` limits it to PMOS diffusion (`"pmos"`) or to ties (`"tap"`), and `except: "tap"` leaves ties out (SKY130's licon.5 is for device diffusion; a tie's contact is held to licon.7 alone, 0 on two sides and 0.12 µm on the others). `bareIn` (a marker layer) exempts an inner shape inside that marker that none of the `outer` layers touch at all, the foundry's own exception for an unimplanted Schottky anode (GF180MCU's DF.12 exempts COMP under the Schottky marker); one partly covered is still checked. `note` is the sentence the violation shows, so write it for a person and include the foundry's rule name. |
| `rules.tapDistance` | Latch-up: how far (`value`, nm) any point of transistor diffusion may be from a tie. `tie` is `"well"` (P-diffusion to an N-well tie in the same well) or `"substrate"` (N-diffusion to a substrate tie). `devices` limits a rule to those device ids (thick-oxide transistors often have a shorter limit); the rule without `devices` covers the rest. The generator places ties along long devices to meet it and the built-in DRC checks it. `note` names the foundry rule. |
| `rules.layerSpacing` | Spacing (`value`, nm) between two layout layers `a` and `b`, measured as the true (corner-to-corner) distance between shapes that neither touch nor overlap: field poly to diffusion, a poly contact to diffusion (`aOn: "POLY"`: only `a` shapes on poly), an N-well to diffusion outside it (`bOutside: "NWELL"`, `bType: "n"` for N+ or `"p"` for P+ diffusion). An `a` shape whose same-layer piece touches the `b` shape (a transistor's own gate) is not measured against it. The built-in DRC checks it; `note` names the foundry rule. |
| `rules.wideSpacing` | Spacing (`value`) to a wire of `layer` wider than `width` in both directions (the foundry's wide-metal rule); with `runLength`, only where the two run side by side for more than that (IHP's M1.e: 1 µm). |
| `rules.antenna` | Process antenna limits per layer: `ratio` of the conductor that reaches a gate before any diffusion joins it to the gate's area. `mode` `"area"` (drawn area; poly counts only off the gate) or `"sidewall"` (outline length times `thicknessUm`, else the stackup's thickness). `cumulative` sums metal 1 up to the layer over the whole net, as decks that measure the finished net do. The built-in DRC walks the layers bottom up; without the key it assumes an area ratio of 400 on every metal. A pin of a foundry cell (a pad's ESD) counts as protection. |
| `em` | Electromigration limits per layout layer, from the foundry: `layers.<layer>.jmax` (mA per µm of wire width), `imax` (mA a narrow line may carry whatever its width, so its limit is the larger of jmax·w and imax: IHP's IMAX for minimum-width lines) and `cutMax` (mA per contact or via cut), at `temperature` °C (default 110), with `activationEv` (default 0.9) and `currentExponent` (default 2) for Black's-equation derating to another temperature; `source` names the document. Layers left out get generic limits, moved from 110 °C to the package's `temperature`: 2.5 mA/µm² times the stackup's thickness for a metal (so a 0.1 µm local interconnect gets 0.25 mA/µm at 110 °C), fixed conservative values per cut. The three packages carry their foundry's figures (SKY130 the tech LEF's at 90 °C, with li1 and licon generic since SkyWater gives none; GF180MCU the design manual's at 110 °C; IHP SG13G2 the process specification's at 105 °C). Used by the IR-drop EM check and the analog lint; both work on the DC operating point's currents. |
| `derived` | Mask layers the foundry wants but nobody draws: `grow` nm around every `from` shape (only those over `over`), merging shapes closer than `merge`. |
| `devices.<id>.layers` | Extra mask layers for one device (threshold implants, thick-oxide markers, resistor and diode markers), `grow` nm around its transistor diffusion (one box per junction for a diode), around the whole device with `"around": "cell"`, around each resistor body with `"around": "body"`, around each body with its contacted heads with `"around": "unit"`, or around each contacted head but not into the body with `"around": "heads"` (a high-resistance poly's implant, which stops where the body begins), around each gate (the device's poly over its diffusion, ties included) with `"around": "gate"` (SKY130's `hvtp` over the `cap_var_hvt` gate), around the device's own N-well with `"around": "well"` (with a negative `grow`, a buried layer inside it: IHP's `nBuLay` under the varactor), or around its drawn diode marker with `"around": "marker"` (GF180MCU's Schottky marker and the deep N-well around `sc_diode`). With `"body"`, `across` nm replaces `grow` across the resistor's width only (a salicide block that overhangs the poly while its ends stay on the body's ends). `grow` may be negative. `min` nm widens a box narrower than that about its centre (a mask whose least width is larger than the device: SKY130's `rpm` around a 0.35 µm `res_high_po`). `merge` nm joins two boxes of the mask (from any devices) that are closer than that, by filling the gap where they face each other: GF180MCU's `Dualgate` (DV.2, 0.44 µm), whose native transistor grows it 2 µm and so ends nearer a neighbour's than the others do. A neighbouring unit that does not draw the mask is placed at least `grow` + `merge` from the device. `"around": "island"` draws one box per island of the device's diffusion (each finger of a `splitFingers` transistor), for a mask that may hold one potential only, and `clear` nm keeps every other diffusion that far outside the box: the generator then draws the device's tie as a guard ring `grow` + `clear` from its diffusion instead of a tap beside it (GF180MCU's `NAT` around `nfet_06v0_nvt`: NAT.1's 2 µm, NAT.2's 0.3 µm to unrelated COMP, NAT.6's one potential under each box). |
| `devices.<id>.junction` | Draws a diode as one junction plus a tie: `terminal` (`anode` or `cathode`) is the junction diffusion, `other` (`substrate` or `well`) where the other terminal is tied. `"wellBeside"` (with `terminal: "anode"`) draws an N-well diode as its deck recognises it: the p+ anode diffusion (w × l, the area the deck measures) on the substrate and an N-well of the same size beside it whose n+ tie carries the cathode, both under the device's marker layers (GF180MCU's `diode_nw2ps_03v3`, `diode_nw2ps_06v0`). Without it a diode is a placeholder. |
| `devices.<id>.mim` | Draws a MIM capacitor as the foundry's device: the `MIM` layer (the top-plate mask) over a `bottom` metal plate that reaches past it by `bottomEnclosure`, a grid of `via` cuts (pitch `viaPitch`, else the via's own rules) kept `viaEnclosure` inside the MIM shape, the `top` metal plate over them, and a strap that leaves the bottom plate `clearance` away before it drops to the routing metal. `minSide` is the smallest plate side. Extraction treats a cut of the `via` layer inside the MIM shape as reaching the top plate only (cuts of other layers under or over the capacitor connect as usual), and the two highest metals over the MIM shape as the plates. `plate` (`{ "name", "gds" }`) writes the top plate to another mask than the `MIM` layer's (SKY130's `cap_mim_m3_2`, whose plate is `capm2` between metal 4 and metal 5). Without it a capacitor is a placeholder. |
| `devices.<id>.contactSlot` | Resistors whose heads hold the foundry's slot contacts (a high-resistance poly, SKY130's `res_high_po` and `res_xhigh_po`): each head is the body's width and `length` + `enclosure` long and holds `layer` cuts `width` × `length` nm along the body, `spacing` apart across the head and `enclosure` inside it; metal 1 covers the head. The built-in DRC takes such a cut as a slot, not as a contact of the wrong size. Without it a head holds square contacts. |
| `devices.<id>.diffusionBody` | Resistors whose body is not poly: `implant` (`NIMP` or `PIMP`) over a diffusion body and its contacted heads, `well: true` to put it in an N-well whose tie is its substrate pin, or `layer: "NWELL"` for a well resistor (the body is the N-well, each end a well tie on `implant`). Extraction recognises the body under the device's marker layer. SKY130's `res_generic_nd`/`pd`, GF180MCU's `nplus_u`, `pplus_u`, `nplus_s`, `pplus_s` and `nwell`. |
| `devices.<id>.splitFingers` | Transistors: each finger and multiplier copy is its own one-finger strip, so no poly joins two gates (GF180MCU's native `nfet_06v0_nvt`, whose NAT layer may not hold a shared poly bar: NAT.9). Not in a modgen or matched pair, and without dummies. |
| `devices.<id>.contactGap` | Extra space in nm between a resistor's head contacts and its body, for decks that keep contacts away from a salicide block or resistor marker. |
| `devices.<id>.tieGap` | The least distance in nm from the device to the diffusion of its tie, when the foundry asks for more than the diffusion rules give: from a resistor's head to its substrate tie (room for a layer around the heads, GF180MCU's `ppolyf_u_1k`), or from a junction diode's diffusion to the tie of its other terminal (SKY130's 11 V `diode_pw2nd_11v0`, whose MV diffusion keeps 0.37 µm from a p+ tap). |
| `devices.<id>.lvsVariables` | `-rd` variables the KLayout LVS deck needs to compare this device: GF180MCU extracts one value per run of `poly_res` (`1k`, `2k`, `3k`) and of `mim_cap` (`1`, `1.5`, `2`), so `ppolyf_u_2k` carries `{ "poly_res": "2k" }`. They are added to the deck's own variables for a layout that holds the device. A layout whose devices ask for two values of one variable cannot be compared in one run, and the job says so (check them in separate cells). |
| `devices.<id>.well`, `wellSpacing` | N-well enclosure and well-to-well spacing when this device needs more than the general rule (high-voltage wells). |
| `devices.<id>.cell` | Places this device as a fixed foundry cell (an entry of `cells`) instead of drawing it: one placement per multiplier, each routed to the cell's pins. |
| `cells.<id>` | A fixed ("opaque") foundry cell, placed exactly as the foundry drew it: see [Foundry cells](#foundry-cells-cells). |
| `devices.<id>.signoff` | The generated cell for this device passes the foundry's DRC and LVS decks. Set it only after running them: the app warns about every device in a layout that lacks it. |
| `devices.<id>.mosVaractor` | Draws a MOS varactor (a `capacitor` with `plus`, `minus` and `substrate` pins) as one gate (the plus pin) across n+ diffusion drawn as the tie of its own N-well (the minus pin), contacted `contactGap` nm from the gate on both sides, the gate contacted on a head above the diffusion, the N-well `wellPastPoly` nm past all of the gate's poly, and a substrate tie beside the well (`tieGap`): SKY130's `cap_var_lvt` and `cap_var_hvt`. w is the gate's width along the diffusion, l its length. |
| `devices.<id>.varactorPair` | Draws a differential MOS varactor (a `capacitor` with `plus`, `minus`, `bulk` and `substrate` pins; the `nx` parameter counts finger pairs) as two interleaved poly combs, so each plate is one piece of poly: the plus fingers rise from a contacted bar below an n+ diffusion (the N-well's tie, the bulk pin), the minus fingers hang from one above it, `fingerSpacing` nm apart. The varactor's core ends `coreInset` nm inside the diffusion (write it with a `layers` entry around `"well"` grown -(`wellEnclosure` + `coreInset`): IHP's `nBuLay`); each finger runs w into the core and stops `endGap` nm (or a contact and its `contactGap`s, if more) short of its far edge, where well contacts stand between the other plate's fingers. Well contacts also stand in a column on each side `contactGap` from the outer fingers; the N-well reaches `wellEnclosure` past the diffusion, a substrate tie `tieGap` beyond it. Extraction measures w inside the core: IHP's `sg13_hv_svaricap`. |
| `devices.<id>.schottky` | Draws a Schottky diode: the cathode an n+ diffusion of w × l (the area the deck measures), the anode an unimplanted diffusion of the same size at least `anodeGap` nm beside it, both contacted, under one diode marker; write the foundry's Schottky marker and the deep N-well (`wellEnclosure` past the marker) with `layers` entries around `"marker"`. A substrate-tie ring on the circuit's ground stands `ringGap` nm outside the deep well (GF180MCU's DN.3, DF.18, DF.19 and NW.3): GF180MCU's `sc_diode`. Give the package's implant enclosure rule `bareIn` so the built-in DRC takes the bare anode as the foundry does. |
| `devices.<id>.text` | A text the foundry's decks recognise the device by (`{ "text": "SVaricap", "gds": [63, 0] }`), written on the middle of the device's diffusion's left edge (an inductor's: the middle of its marker). |
| `devices.<id>.spiral` | Draws an `inductor` (params `w`, `s`, `d` in µm: wire width, space between turns, inner diameter across the flats; `nr` turns) as an octagonal coil on the package's top metal, crossing on the metal below (`topology`: `"symmetric"`, ports side by side; `"single"`), under the `IND` marker layer drawn `markerMargin` nm past it; the leads run `lead` nm past the coil, across the marker's edge, to via stacks down to metal 2. `ports` names each pin's port text (`{ "la": "LA", "lb": "LB" }`), written on `IND`'s text layer where its lead crosses the marker's edge, under a box on `IND`'s pin layer reaching `portReach` nm each side of it. Extraction finds the device by its marker and measures w, s, d and nr from the coil (one turn: s is the gap between the leads, as the foundry draws it); inside the marker the coil is not a wire; the built-in LVS compares w, s, d within 5 % and nr exactly. The model is the RF extraction of the coil (`modelGhz`, default 5: where the skin ladder is fitted). Dummy fill keeps out of the marker. A device with a `centretap` pin is drawn with a centre tap (its model `.subckt <name> p n ct sub`) and its port text named too (`{ "la": "LA", "lb": "LB", "lc": "LC" }`); `portsInside: true` draws it as IHP's PCell does: even turns, the ports leaving the innermost turn on the metal below, the tap leaving the outermost on the top metal. IHP's `inductor2` and `inductor3`. |
| `devices.<id>.markerExempt` | By check, rules whose findings inside the device's marker do not count, with why: `{ "drc-magic": { "rules": ["TM2.bR"], "why": "..." } }`, with `layer` the marker's layer when it is not `IND` (IHP's MIM capacitor: Magic's Slt.c inside `MIM`). For a rule the foundry's own deck exempts inside the marker while a deck that cannot see the marker still reports it there (IHP's KLayout deck checks TM2.bR outside `IND` only; Magic's tech does not read `IND`). The report lists them apart (`exempt`). |
| `devices.<id>.uncompared` | Sign-off checks that cannot compare this device, by check, each with why: `{ "lvs-netgen": "..." }`. The check leaves the device out of the schematic it compares and its result says so with the reason (`job.uncompared`); everything else is still compared. Use it only where the foundry's own setup cannot compare the device (IHP's Magic writes `sg13_hv_svaricap` as a Verilog-A device that Netgen 1.5 skips) and another LVS check of the package does. |
| `devices.<id>.signoffExcept` | Values of a parameter at which a `signoff` device is drawn as the foundry draws it but a deck still fails, with which deck and what it flags: `{ "w": { "values": [0.5], "note": "..." } }`. An instance at one of them is unproven (the sign-off coverage note and the tapeout precheck name it with the note); every other value is signed off. |
| `devices.<id>.signoffNote` | Why the device is not `signoff`: which deck fails, and on what (or what the generator cannot draw yet). Every device without `signoff` carries one. The app shows it where the device is met: a "not sign-off ready" mark with the reason in the device menu, the properties panel, the sign-off coverage note and the tapeout precheck; the MCP server's `get_pdk_devices` gives `signoff: { ready, note }` (`deviceSignoff` in `core/device-offer.ts`). |
| `devices.<id>.foundryFindings` | For a device laid out as a foundry cell: findings a deck reports inside each placement of that cell, by check (`{ "drc-magic": { "count": 4, "rules": ["LU.d, LU.d1"] } }`; each rule as `readSignoffRun` names it: Magic's code in parentheses, or its message when it has none), the foundry's own as delivered. Such a device may be `signoff` when nothing is flagged outside the cell. A run then passes when every finding lies inside a foundry cell and each placement holds exactly what the package records (the count and, when given, the same set of rules); the report says how many are the foundry's. More, fewer, another rule, or findings inside a cell that records none fail, with expected against found and what to do (reinstall with `npm run setup <pdk>`, or record the new findings after reviewing them). Its note (generated, shown with the device) says the count, and the engine tests require exactly that per placement. |
| `density.<layer>` | Density limits for one layout layer over the whole chip: `min` and `max` (0..1), checked in `window` × `window` nm squares stepped by `step` (default half a window; a chip smaller than a window is one window; without `window` the limits are global, over the whole chip as one window), with the foundry's `rule` name. `fill` describes its dummy fill: squares of `size` (`height` for a stripe), `spacing` apart, `keepout` from drawn shapes of the layer and `keepoutLayers` from drawn shapes of others, `keepoutMasks` from the masks the package writes around devices (by the name in `layout.devices.<id>.layers` or `layout.derived`: GF180MCU's poly fill 19.7 µm from RES_MK, DPF.8, and 1 µm from Dualgate, DPF.6d); every mask a deck's fill rule names needs one, even one the other keep-outs keep fill clear of today (`test/fill-rules-engine.test.ts` reads the deck's rules and checks), `deviceCellKeepout` from the outline of each placed foundry device cell (IHP's bipolars: AFil.e, GFil.f, MFil.d, TM1Fil.d), `edge` from the chip edge, on the foundry's fill layer (`name`, `gds`). `over` puts each square on the fill of another layer (poly fill on active fill), `overhang` past it; without `height` it covers that shape whole. `deviceCellKeepout` keeps the fill that far from the outline of each placed foundry device cell (IHP: its bipolar transistors). |
| `parasitics.layers` | Per layout layer: `sheetRes` (Ω/sq), `areaCap` (aF/µm²), `fringeCap` (aF/µm of edge), `couplingCap` (aF/µm to a neighbour at minimum spacing), `couplingOffset` (µm: at a gap g the coupling is couplingCap · (s_min + offset) / (g + offset), Magic's `sidewall`; 1/g without it); cut layers give `cutRes` (Ω per cut). |
| `parasitics.overlapCap` | Capacitance where two layers overlap (aF/µm²), keyed `"UPPER/LOWER"`; derived from the two `areaCap`s when left out. |
| `parasitics.couplingHalo` | How far side-by-side coupling reaches (µm, Magic's `sidehalo`); 3 minimum spacings without it. |
| `parasitics.sideOverlapCap` | Fringe from an edge on one layer to a plate of another net on another layer outside it (aF/µm of edge), keyed `"EDGE/PLATE"` (Magic's `sideoverlap`). A plate below the edge also takes that fringe off the edge's capacitance to the substrate. |
| `parasitics.fringeHalo` | How far an edge's fringe spreads (µm): the Magic deck's `sidehalo`, within which Magic shields the fringe (it reads `fringeshieldhalo` and ignores it); a plate from d1 to d2 out takes (2/π)(atan(m·d2) − atan(m·d1)) of it (m = 0.02 × the overlap density, per µm), and a neighbour on the edge's own layer at d shields 1 − (2/π)atan(m·d) of its fringe to the substrate. Without it only a plate at the edge takes the fringe (Magic's older model). |
| `parasitics.junctionCap` | Junction capacitance of drawn diffusion the device model does not count (aF/µm²). |
| `parasitics.source` | Where the numbers come from; written into every extracted netlist. |
| `signoff.magic` | Magic's start-up file, the environment it needs and the DRC `style`. Used for DRC and to extract the netlist for LVS. |
| `signoff.klayout` | The KLayout DRC deck and its `-rd` variables. `{gds}`, `{report}`, `{cell}` and `{tech}` are filled in. |
| `signoff.netgen` | Netgen's setup file. LVS needs both `magic` and `netgen`. |
| `signoff.magicAntenna` | Runs Magic's `antennacheck` with the `magic` start-up file (`{}` is enough); the deck's antenna rules come from the tech file. |
| `signoff.klayoutAntenna`, `signoff.klayoutDensity` | KLayout antenna and density decks with their `-rd` variables (as `klayout`). They may be the main DRC deck with other switches (GF180MCU's `gf180mcu.drc` with `antenna` or `density`) or decks of their own (IHP's `rule_decks/antenna.drc` and `density.drc`). |
| `signoff.klayoutLvs` | A KLayout LVS deck and its `-rd` variables (`{gds}`, `{report}`, `{cell}`, `{schematic}`, `{netlist}` and `{tech}` are filled in). `elements` names the SPICE element the deck's reader expects per device kind in place of the simulation netlist's subcircuit call (`{ "nmos": "M", "pmos": "M" }`). Ideal R, C and L get a model name of their own (`ideal_r`, ...) and behavioural parts become stand-ins the layout cannot match, so the deck reads every schematic and never reports a false match. `hierarchicalVariables` replace `variables` when the layout keeps standard cells or macros whole (IHP: `{ "run_mode": "deep" }`, so the cells' own pin labels stay inside them); a chip with a pad ring takes them for its core step only, and its full run keeps `variables`, since the foundry's pad cells do not compare cell by cell. A ready schematic netlist (`schematicNetlist`, a foundry CDL) goes to KLayout with the package's devices as elements and to Netgen as the package's subcircuit calls, keeping only the parameters the package's own line writes (`subcircuitDeviceNetlist`). |

Paths under `signoff` are relative to the package's installed `tech` folder, which a
`sources` entry with `"dest": "tech"` (or `tech/...`) fills. `{tech}` stands for that
folder. The programs ship with Latchworks (`resources/signoff`, see `core/signoff-tools.ts`):
it runs `LATCHWORKS_MAGIC`, `LATCHWORKS_KLAYOUT` or `LATCHWORKS_NETGEN` when set, else the
bundled copy, else `magic`, `klayout` and `netgen` from the PATH, and says what to do when
none is found. The bundled KLayout is a batch build (`strmrun`): a deck must run without
KLayout's GUI or Python (every deck of the three packages does).

A check is offered when its deck is declared: Magic DRC, KLayout DRC, LVS with Magic
extraction compared by Netgen, and LVS with a KLayout deck (GF180MCU's `gf180mcu.lvs`,
which has no Magic or Netgen setup, and IHP SG13G2's `sg13g2.lvs`, run with
`disable_tap_extraction=true` so ties need no schematic device, as with Netgen). On GF180MCU
and IHP SG13G2, DRC and LVS can both run with KLayout alone. GF180MCU's DRC and LVS decks run with
`run_mode=deep`: in flat mode its DRC deck (with KLayout 0.30) stops with "not an original
layer used in netlist extraction" on any DNWELL, the foundry's own bipolars included, and its
LVS deck takes the labels inside the bipolar cells as names of the parent's nets. Its LVS
schematic writes a bipolar with `m=N` as N parallel copies (`elements` maps `npn` and `pnp` to
`Q`), which the deck combines like the N placed cells. IHP SG13G2's DRC and antenna decks run deep too, for speed (a pad
ring's DRC in a quarter of the flat run's time, with the same findings): a deep deck reports a
finding in the cell it lies in, which the reader places back in the layout. They run from the layout workspace (**Verify → Sign-off**),
from `node tools/cli.ts signoff <projectDir>`, and from the MCP tool
`generate_and_verify_layout` with `signoff: true`. A deck that stops early is reported as
stopped, never as clean.

Antenna and density checks are offered the same way when `magicAntenna`, `klayoutAntenna` or
`klayoutDensity` is declared (**Verify → Chip finishing**, `signoff --check antenna-klayout`).
Density limits belong to the whole chip, so the density deck runs from the Density panel
(or `signoff --check density-klayout`, `--die <µm>`, `--fill`) and not with the other checks.
The built-in estimate (`core/density.ts`) checks every `density` layer as you edit, and Fill
(`core/fill.ts`, **Verify → Fill**, `node tools/cli.ts density --fill`, MCP `add_fill`)
adds the dummy fill. Fill shapes have no net: extraction, LVS and PEX ignore them, the
built-in DRC checks their widths and spacings like any shape, and the GDS has them on the
fill layer. `test/signoff-engine.test.ts` fills a 120 µm die on every package with fill and
runs every deck on it.

To prove a new device, lay it out alone and with its neighbours, run every deck, and only
then set `signoff: true`. `test/signoff-engine.test.ts` runs the decks on every package
when the programs are installed.

#### Foundry cells (`cells`)

Some devices are only correct as the foundry drew them: the bipolars of SKY130 and GF180MCU,
and the I/O pads and seal rings of every open PDK. A package declares each such cell once and
a device points at it with `devices.<id>.cell`:

```json
"cells": {
  "npn_05v5_W1p00L1p00": {
    "label": "NPN 1 x 1 um (sky130_fd_pr__rf_npn_05v5_W1p00L1p00)",
    "file": "cells/sky130_fd_pr_bjt.gds",
    "structure": "sky130_fd_pr__rf_npn_05v5_W1p00L1p00",
    "device": "npn_05v5_W1p00L1p00",
    "bbox": [0, 0, 8620, 8620],
    "pins": [
      { "name": "e", "layer": "MET2", "box": [3805, 3805, 4815, 4815] },
      { "name": "b", "layer": "MET2", "box": [3240, 5670, 3560, 5960] },
      { "name": "c", "layer": "MET2", "box": [5140, 7680, 5460, 7970] }
    ],
    "keepout": { "NWELL": 4500, "DIFF": 400, "MET1": 170, "MET2": 140, "VIA1": { "clearance": 190, "box": [3805, 3805, 4815, 4815] } }
  }
}
```

| Field | Meaning |
|---|---|
| `file` | The GDS file under the installed `tech` folder (`cells/...`). It must use a 1 nm database unit. A `sources` entry installs it; `subset` cuts a large library down to the cells the package places. |
| `structure` | The structure (cell) name in that file. Everything it places comes with it. |
| `label` | What the editor and the warnings call it. |
| `device` | The package device it is. Extraction reports a placement as that device, so LVS compares it by device id (an `npn` of one size never matches another size). |
| `bbox` | Its outline in its own coordinates (nm). |
| `upright` | Optional: why the cell may not be turned a quarter (a deck reads it by orientation: IHP's KLayout LVS measures an HBT's emitter length along the cell's vertical axis). A quarter turn of a placement is refused with this reason; a half turn (mirrored both ways) and mirrors are allowed. The properties panel (schematic and layout) and the MCP `get_pdk_devices` list say so before a turn is tried (`deviceOrientationNote` in `core/device-offer.ts`). |
| `params` | The device parameters the structure was drawn with (`{ "nx": 1, "le": 1 }` for IHP's `npn13G2L`). They are the only values the app offers for those parameters (read-only when there is one; `paramChoices`), and an agent edit with another value is refused with the valid ones. An instance whose parameters differ (a saved project) cannot be this cell: the check warns how to fix it, it still simulates, and the generator draws a placeholder for it, marks it unproven (so the sign-off coverage and the tapeout precheck name it) and adds a note that says to set the parameter to the cell's value (the multiplier gives more copies) or to replace it with the foundry's own cell before tapeout. The built-in LVS compares a foundry device by id only. |
| `pins` | Pieces of its metal on a layout layer, by device pin name. The generator routes to these and the extractor connects the parent's nets there. `"substrate": true` marks a pin that is the substrate (a vertical PNP's collector): it is joined to the substrate, so tying it to any other net is an LVS short. |
| `keepout` | Per layout layer, how far (nm) everything of ours keeps away from the cell: a number grows the `bbox`, `{ "clearance", "box" }` grows a smaller region (the emitter, say, on the via layers the router may use around it). |

What each part of Latchworks does with it:

- **Layout generator**: places the cell (a `LayoutRef` with `device` set to the schematic
  instance), climbs from each pin to the first metal above every keep-out metal with cuts
  that stay on the pin, and routes there. A substrate or bulk pin that the cell does not have
  gets a substrate tie beside it.
- **Built-in DRC**: does not check the inside of the cell (the foundry did). It checks that
  nothing of ours, and no pin of another foundry cell, enters the keep-out, except a via landing
  that stays on one of the cell's own pins.
- **Extraction and built-in LVS**: the cell is a black box: one device of the declared id with
  its pins on the nets that reach them (`flattenLayout(...).opaque`).
- **Netgen LVS**: Magic reads the flattened GDS and renames each placed foundry structure to
  `<structure>_foundry` before it extracts, so a structure that has the name of the model it
  holds (IHP's `pnpMPA`) stays a subcircuit of its own and Netgen still sees the device inside.
- **GDS and OASIS export**: the library cell that stands for it (outline, pins, keep-out) is not
  written. The foundry's structure is copied from the installed file record for record (GDS)
  and placed by an SREF, also in the flattened GDS the sign-off decks get, so the decks see the
  foundry's own geometry. OASIS writes the same structures from their parsed shapes (boxes, polygons, paths, texts and placements; GDS properties are not carried). A
  missing file stops the export and says to run `npm run setup <pdk>`.
- **Layout editor**: draws the outline shaded with the cell's label and its pins; select,
  move, turn and mirror the instance as any device; Descend (X) opens the foundry's geometry
  read-only and Return (Shift+X) comes back.

Prove a cell like any device: lay it out alone and beside others, run every deck, then set
`signoff: true` on the device. The files are fetched only by `npm run setup`; the desktop app
carries them in its bundled `pdk-data/<id>/tech/cells`, and the app reads them from its own
backend, so nothing about a design leaves the computer.

#### Foundry PCells (`pcellLibraries`, `devices.<id>.pcell`)

A device may be drawn by the foundry's own generator instead of Latchworks': a KLayout Python
PCell library the package installs. The cell is placed as a [foundry cell](#foundry-cells-cells)
made at run time, so everything above holds for it (a black box to extraction and the built-in
LVS, its own geometry to the decks). Our generator stays the default and the fallback: the PCell
is used only when the generation asks for it (`pcells: true`: MCP `generate_and_verify_layout`
`pcells`, the app's Generate options → Foundry PCells), so a layout does not depend on what the
computer that generates it has installed.

```json
"pcellLibraries": {
  "SG13_dev": {
    "engine": "klayout-python",
    "label": "IHP sg13g2_pycell_lib",
    "paths": ["pycell/python", "pycell/python/pycell4klayout-api/source/python"],
    "import": "sg13g2_pycell_lib",
    "technology": "sg13g2",
    "version": "IHP-Open-PDK 266cbed, pycell4klayout-api 9373e63, pypreprocessor cf1ff9b"
  }
},
"devices": {
  "rsil": {
    "pcell": { "engine": "klayout-python", "library": "SG13_dev", "cell": "rsil",
               "params": { "w": "{w}u", "l": "{l}u", "Calculate": "R" },
               "pins": { "p": "PLUS0", "n": "MINUS0" } }
  }
}
```

| Field | Meaning |
|---|---|
| `pcellLibraries.<name>` | A library, by the name it registers under in KLayout. |
| `engine` | `klayout-python`: Python with KLayout's `klayout` module (pip), `pya` made of `klayout.tl`, `klayout.db` and `klayout.rdb`. |
| `paths` | Folders below the installed `tech` folder put first on Python's path; `sources` entries install them (pinned in `sources.lock.json`). |
| `import`, `init` | The module whose import registers the library, and a function of it to call after (optional). |
| `technology` | The KLayout technology the library is bound to (the layout drawn into gets it). |
| `version` | The library's version (the commits it is installed from). Part of each cell's key; a project's cell of another version is kept as drawn, with a note. |
| `env` | Variables the library reads, set when not already set (optional). |
| `devices.<id>.pcell.library`, `cell` | The library and the PCell in it. |
| `params` | The PCell's parameters: text with `{param}` replaced by the instance's value (`"{w}u"`), a whole `"{param}"` passed as the number, anything else as written. |
| `pins` | Each device pin's terminal in the PCell (the `PIN_INFO__TERM_NAME` property on its pin shapes); a substrate or bulk pin left out gets a tie beside the cell. Each must be on a metal. |
| `keepout` | Per layout layer, how far (nm) our shapes keep from the cell; the layer's spacing by default. |
| `upright` | Why the cell may not be turned a quarter (its decks measure it along its own axes). Without it, a cell whose pins stand one above another (a resistor drawn along y) is turned so each pin's riser climbs clear of the others. |

How it runs:

- **The runtime**: `LATCHWORKS_PYTHON`, else the `pcell-runtime` add-on (a relocatable CPython with
  a pinned `klayout` wheel: `tools/addons/build-pcell-runtime.sh`), else `python3` / `python` on PATH
  that can import `klayout` (`findPcellRuntime` in `core/pcell-node.ts`). One driver
  (`core/pcell-driver.ts`) reads a JSON request on stdin, draws the cell flattened into one
  structure, writes it as GDS (no timestamps, no context) and answers with the Python and KLayout
  versions, the outline, the layers and the pin shapes.
- **The key**: SHA-256 of the package, its version, the library and its version, the cell and the
  rendered parameters. Cells are cached in `<cache>/pcells/<pdk>/<runtime>/`, one folder per
  Python, KLayout and driver.
- **The project keeps each cell**: `pcells/<device>-<key>.gds` and its record `.json` (format
  `latchworks.pcell/1`: engine, library and version, Python and KLayout versions, parameters,
  SHA-256, outline, layers, pins), written when a layout that places it is saved. A project opens,
  checks, exports and signs off from these files without Python; a damaged one is left out with a
  note to regenerate.
- **Without a runtime** (or when the PCell fails), the device is drawn by Latchworks, with a note
  saying why and, when no Python is found, offering the add-on.
- `cli pcells` and MCP `pcells` report the runtime, the package's PCell devices and the project's
  cells.

Mark a PCell only on a device whose cell passes every deck beside ours (`test/pcell-engine.test.ts`).
IHP SG13G2 names one for `rsil`, `rppd` and `rhigh`. Not for its transistors (IHP's MOS PCell's gate
pin is bare poly with no contact, and its fingers' gates are not joined, so nothing climbs to it),
nor for `cmim` (its MINUS pin is the whole Metal5 bottom plate under the TopMetal1 top plate, so a
riser from it would cross the top plate).

#### Pad ring and seal ring (`padRing`, `sealRing`, `chipNotes`)

A package that declares its foundry's I/O library as `cells` can describe how they make a ring,
and its seal ring as rules; `core/pad-ring.ts` then puts them around a core (Layout, **Verify →
Pad Ring**, `node tools/cli.ts padring`, MCP `pad_ring`). IHP SG13G2 declares both; SKY130
declares a pad ring of `sky130_ef_io` (below) and no seal ring. IHP's:

```json
"padRing": {
  "library": "sg13g2_io", "depth": 180000, "site": 1000, "edge": 125000,
  "corner": "io_corner", "fillers": ["io_fill1", "io_fill2", "io_fill5", "io_fill10", "io_fill20"],
  "kinds": {
    "analog": { "cell": "io_analog", "label": "Analog", "role": "signal", "ports": ["pad", "padres", "vdd", "vss", "iovdd", "iovss"], "bond": "pad", "core": ["pad"] },
    "vdd": { "cell": "io_vdd", "label": "Core supply (vdd)", "role": "core-supply", "ports": ["vdd", "vss", "iovdd", "iovss"], "bond": "vdd", "tie": "vdd" }
  },
  "rails": { "vdd": { "role": "core-supply" }, "vss": { "role": "core-ground" }, "iovdd": { "role": "io-supply", "net": "iovdd" }, "iovss": { "role": "io-ground", "net": "iovss" } },
  "required": ["vdd", "vss", "iovdd", "iovss"],
  "netlist": "cells/cdl/sg13g2_io.cdl", "substrate": "sub!", "lvsVariables": { "disable_tap_extraction": "false" },
  "bondpad": { "width": 70000, "height": 77000, "x": 5000, "y": -77000, "pin": "pad", "label": [134, 25], "conductor": "TOPMETAL2",
               "layers": [{ "gds": [134, 0] }, { "gds": [41, 0], "box": [0, 0, 70000, 70000] }, { "gds": [9, 0], "box": [0, 0, 70000, 70000], "grow": -2100 }] },
  "route": { "horizontal": "MET4", "vertical": "MET5", "width": 500, "spacing": 600, "margin": 10000 }
}
```

| Field | Meaning |
|---|---|
| `library`, `label` | The I/O library's name, for messages and the netlist. |
| `depth` | How far the ring reaches in from its bond edge: the height of its deepest cell (cells may differ: SKY130's pads are 197.965 and 200 µm, its corner 204). The core and its wiring stay inside it. Each ring cell is declared under `cells` as the foundry draws it; the generator turns it for each side, its bond edge on the ring's outer edge. |
| `coreEdge` | Which way up the library draws its cells: `"top"` (the default: bond edge at y = 0, core edge up, as IHP's) or `"bottom"` (core edge at y = 0, bond pad up, as SKY130's). The corner is drawn for the die corner where two such cells meet (lower left for `"top"`, upper right for `"bottom"`) and need not be square: its width lies along the side that starts at it, its height along the side that ends at it. |
| `site` | Ring cells start on multiples of it; the die is sized so every side is a multiple, and `fillers` (any widths, widest used first) close every gap by abutment. |
| `edge` | Distance from the die edge to the ring's bond edge, which holds the bond pads and the seal ring. |
| `kinds` | The pads offered: `cell` (a key of `cells`), `role` (`signal`, `core-supply`, `core-ground`, `io-supply`, `io-ground`), `ports` (the subcircuit's pins in netlist order), `bond` (the pin on the bond pad: the chip's terminal), `core` (the core-side pins the core's nets reach, the pad's own net first), `tie` (the rail pin a supply pad ties the core's supply to) and `rail` (the rail a supply pad feeds, when its `bond` pin is a port of its own). A `bond` pin that is also a rail or a core pin is on that net (IHP's `vdd` pad: the terminal is `vdd`). A `bond` pin of its own is a net of its own, joined to the rail or the core pin only inside the cell, so black-box LVS sees two nets: the terminal is named after the `rail` (`vccd_pad`) or the core net (`in_pad`), with a number on a second pad of the same (`vccd_pad2`). |
| `rails` | The rails every ring cell carries and joins by abutment: the core's supply and ground (`core-supply`, `core-ground`: on the core's nets), the ring's own I/O supplies (`io-supply`, `io-ground`, with the chip's net name), and `bus` for any other the cells carry (SKY130's analog buses and its `_Q` supplies), on its `net` or, without one, its own name. Two rails with the same `net` are one net (SKY130's `VSWITCH` and `VDDIO`, which its link cell joins). |
| `links` | Optional: cells every ring gets one of because they join rails inside themselves (SKY130's `connect_vcchib_vccd_and_vswitch_vddio` slice). The generator places them on the side with the least pad width. Declare the pins of the rails such a cell's netlist leaves out (it joins them, so its CDL has no port for them, while its LEF does): the black-box schematic gives the box those ports too. |
| `padGap` | Optional: filler (nm, rounded up to `site`) kept on both sides of every pad and link cell, between two of them and between one and a corner. For a library whose pads draw past their own outline onto the cell beside them: SKY130's low-voltage clamp pads strap 11 µm onto their neighbour's rails, which is clean over a bus filler and a few hundred via findings over another pad (`test/signoff-engine.test.ts` holds KLayout DRC to flagging pads that abut). |
| `domainPad` | Optional: the `signal` kind (with a `core` pin) that brings a further supply or ground domain of the core in on its own pad. The core rails join every ring cell by abutment, so they carry one supply and one ground; a core with more domains (`vdda` and `vddd`) gets a core-supply or core-ground pad naming the other net, which the generator turns into this kind wired to that net's core pin (`ChipRing.domains` lists each domain with its pads). Left out, the library's analog signal pad is used. |
| `required` | Kinds a ring needs at least one of; the generator refuses a plan without them and says which to add. |
| `netlist` | The foundry's CDL of the pad cells (below the installed `tech` folder). For LVS, every pad, corner and filler becomes an instance of its subcircuit, and the subcircuits it calls are written into the schematic netlist the decks compare. Missing, it stops the check and says to run `npm run setup`. |
| `netlists` | Optional: further netlists read after `netlist`, for a library that keeps its cells in several files (SKY130's analog pads and the `sky130_fd_io` cells the wrappers call). A subcircuit is taken from the first file that defines it. |
| `substrate` | The CDL's substrate net (`sub!`): made a port of every subcircuit that uses it and tied to the core's ground. |
| `lvsVariables` | KLayout LVS `-rd` variables used instead of the package's own for a chip with a pad ring (IHP's pads need tap extraction). |
| `bondpad` | Optional: left out when the pad cells carry their own bond pad (SKY130's), and then each pad's declared `bond` pin, where it lies nearest the die edge, is the chip's terminal (its pin and label), and nothing is drawn. Otherwise the bond pad drawn on each pad's bond edge from the package's rules (the foundry's library has none in its cells): a `width` × `height` rectangle at `x`, `y` in the pad cell's coordinates, on every `layers` entry (`box` draws a smaller part, `grow` shrinks or grows it), landing on the pad's `pin`; `label` is the text layer of the chip's terminal and `conductor` the layout layer it is. |
| `route` | The wiring from pad to core: wires along x on `horizontal`, along y on `vertical`, at `width` and `spacing`, with tracks starting `margin` outside the core. Nothing of the ring is drawn above the core except the last piece into each pin, which enters from outside the core on the pin's own layer. A pin that no straight run on its own layer can reach from the core's edge is refused with what to change. |

`sealRing` describes the seal ring as the foundry's own generator draws it (IHP's
`sealring_code.py`): bands `width` wide along the four die edges, the corners turned in a
staircase of `steps` square steps, `edge` from the die edge to the passivation band
(`passivation`), `metalGap` to one band on every `metals` layer, a line of every `cuts`
layer `cutInset` inside it, and `boundary` over the whole die. It is a drawn cell
(`LayoutFoundry.drawn`): written into the GDS as polygons, a black box with a keep-out to the
built-in checks.

`chipNotes.padRing` and `chipNotes.sealRing` replace the generic message a package without a
pad library or seal ring rules gives (what to do instead). A package with a pad ring and no seal
ring (SKY130) keeps `edge` free at the die edge and every generated chip carries the note.

SKY130's pad ring, the library whose pads carry their own bond pad:

```json
"padRing": {
  "library": "sky130_ef_io", "depth": 210000, "coreEdge": "bottom", "site": 1000, "edge": 6000,
  "corner": "io_corner", "fillers": ["io_fill1", "io_fill5", "io_fill10", "io_fill20"], "links": ["io_connect"], "padGap": 12000,
  "netlist": "cells/sky130_fd_io/.../cdl/sky130_ef_io.cdl", "netlists": [".../spice/sky130_ef_io__analog.spice", ".../spice/sky130_fd_io.spice"],
  "rails": { "VCCD": { "role": "core-supply" }, "VCCHIB": { "role": "core-supply" }, "VSSD": { "role": "core-ground" },
             "VDDIO": { "role": "io-supply", "net": "vddio" }, "VSWITCH": { "role": "io-supply", "net": "vddio" }, "VSSIO": { "role": "io-ground", "net": "vssio" },
             "VDDA": { "role": "io-supply", "net": "vdda" }, "VSSA": { "role": "io-ground", "net": "vssa" }, "AMUXBUS_A": { "role": "bus" }, "...": {} },
  "kinds": {
    "analog": { "cell": "io_analog_esd", "label": "Analog, ESD diodes", "role": "signal", "ports": ["P_CORE", "VSSA", "...", "P_PAD"], "bond": "P_PAD", "core": ["P_CORE"] },
    "vccd": { "cell": "io_vccd", "label": "Core supply 1.8 V (vccd)", "role": "core-supply", "ports": ["AMUXBUS_A", "AMUXBUS_B", "VCCD_PAD", "...", "VCCD", "..."], "bond": "VCCD_PAD", "rail": "VCCD", "tie": "VCCD" }
  },
  "required": ["vccd", "vssd", "vddio", "vssio"], "domainPad": "analog",
  "route": { "horizontal": "MET5", "vertical": "TOPMETAL1", "width": 1600, "spacing": 1600, "margin": 10000 }
}
```

It offers the efabless wrappers of `sky130_fd_io`: analog pads with and without ESD diodes, the
clamped core supply and ground (`vccd`, `vssd`), I/O supply and ground (`vddio`, `vssio`) and
analog supply and ground (`vdda`, `vssa`), the corner, four bus fillers and the slice that joins
`VCCHIB` to `VCCD` and `VSWITCH` to `VDDIO`. Not offered: the digital GPIO (`gpiov2`), whose
many control pins a core would have to drive, and the second domain's pads (`vccd1`, `vdda1`),
which share these cells. A chip of the inverter is 776 × 515 µm; Magic DRC (ring cells as
abstract views), KLayout DRC (`sky130A_mr.drc`, the cells in full), Netgen LVS (closed boxes)
and Magic's antenna check pass on it. SKY130 has no KLayout LVS deck, so nothing here compares
the inside of the pad cells with their netlist.

#### Ring cells as closed boxes for Netgen LVS (`lvsBlackBox`)

```json
"lvsBlackBox": { "lef": "cells/lef/sg13g2_io.lef", "cells": ["io_corner", "io_fill1", "io_analog", "io_vdd", "..."], "fromPins": ["npn13G2", "diodevdd_2kv", "..."] }
```

`fromPins` (optional) lists more keys of `cells`, device cells the foundry ships no LEF of
(IHP's HBTs and ESD diodes), compared the same way: their abstract is written from the pins the
package declares for the cell (`pinAbstractLef`: one `PIN` per terminal, one `PORT` per declared
rectangle on the mask layer's name, in the structure's own coordinates, no `OBS`), and on the
schematic side every device laid out as such a cell becomes, per multiplier copy, an instance of
the same-named empty subcircuit on the nets of those pins (a terminal the cell has no pin for,
like an HBT's substrate reached by a tie beside it, is left out; `boxedDeviceCircuit`). Netgen
then checks each copy is there, of the right kind and on the right nets, and the report says
"(foundry device cells compared as closed boxes)". A terminal on the wrong net and a device of
the wrong kind both fail (`test/signoff-engine.test.ts`). Magic DRC and both KLayout decks still
get the whole foundry cell. The foundry's Netgen setup file is used unchanged. `lef` is needed
only when a boxed cell of `cells` is placed.

`magicOpaque` (optional) is a sentence saying why Magic does not look inside the `cells`, for a
library Magic's rules do not describe from the inside (SKY130's I/O cells, which open_pdks
itself gives Magic as abstract views: on their full geometry Magic DRC reports tens of thousands
of findings, 30 622 on one `vddio` pad alone). With it, Magic DRC of a layout that places such
cells reads them as the LEF's abstract views (`magicDrcAbstracts`: the same `lef read`,
`gds noduplicates true` and empty structures as black-box LVS, `SignoffJob.abstractCells`), so
it checks the user's own wiring and the core against the cells' pins, and the report says
"(foundry ring cells as abstract views)" with the sentence. Magic's antenna check needs the
pads' diodes, so it still reads the cells in full (about five minutes for a small ring) and
leaves out what it reports inside them (`SignoffJob.opaqueCells`; 2 073 findings on the
inverter's ring), saying how many. The package's other DRC deck (KLayout) reads the cells in
full. A wire of the user's that is too narrow still fails Magic DRC, and pads that abut without
their filler fail KLayout DRC (`test/signoff-engine.test.ts`).

`magicFlatten` (optional) is a sentence saying why Magic DRC reads the `cells` flattened into the
top cell instead: for a library whose geometry Magic's rules describe but whose hierarchy it
misreads. IHP's sg13g2_io pads carry a substrate contact ring across every pad, split between
the pad, the cells inside it (clamps, diodes) and its neighbour; read hierarchically, Magic's
`exact_overlap` rule on contacts reports each piece ("This layer can't abut or partially overlap
between subcells", over a hundred per seam where an input, output or I/O ground pad meets its
neighbour) and "Can't overlap those layers" where a cell inside a supply pad reaches past its
edge, though the geometry is whole and IHP's KLayout deck finds nothing. With it, the Magic DRC
script flattens each ring cell the layout places, and every structure under it, as it reads the
GDS (`gds flatglob <structure>` before `gds read`, as IHP's own `read_sram_gds.tcl` does for
cells Magic misreads; `magicDrcFlattened`, `SignoffJob.flattenedCells`). Magic then reports
nothing inside IHP's pads (the inverter's ring and one with digital input and output pads, in
about five minutes against nine read hierarchically), so the package records nothing there: a
finding inside a pad fails the run, and one that touches a shape of the user's there is the
user's. The report says "(foundry ring cells read flat)" with the sentence. A Metal2 sliver of
the user's inside an input pad fails (`test/signoff-engine.test.ts`). `magicOpaque` wins when
both are given.

A hierarchical KLayout deck (SKY130's) reports a finding in the cell it lies in, in that cell's
own coordinates. `parseKlayoutReport` keeps the cell (`inCell`) and `readSignoffRun` places it:
a finding inside a foundry cell the layout places is shown in its first placement
(`cellTopBox`) and held to the package's record like any other; one inside a structure the
foundry's cells place has no place in the chip and always fails the run.

`lef` is the foundry's LEF of its I/O cells (below the installed `tech` folder, installed by
setup with a pinned hash, bundled with the other cell files) and `cells` the keys of `cells`
that LVS with Magic and Netgen compares as closed boxes. On a layout that places any of them,
or whose pad plan asks for them (`lvsBlackBoxes`), the job reads the LEF's abstract views
first (`lef read`, then `gds noduplicates true` so the GDS structures of the same name are not
read over them), extracts with `ext2spice blackbox on`, writes each boxed cell into the
schematic as an empty subcircuit of its pins (nothing of the foundry's CDL inside, no substrate
threaded through), and runs Netgen with `-blackbox`. The job's GDS keeps the references to
the boxed cells but writes their structures empty (`GdsExportOptions.abstracts`): on IHP's
inverter chip the job is 0.16 MB instead of about 43 MB. Each ring cell must then be present, of
the right kind and on the right nets; what is inside it is the foundry's own, taken as
delivered. The LEF's `OBS` sections are left out (`abstractLef`): Magic paints an obstruction
over the pins it covers (IHP's pads cover their whole TopMetal1/2), which would cut each pin
off the wires that land on it and split a supply into `vdd` and `vdd_uq1`. Obstructions only
restrict routing, so no connection changes; but a wire of the user's drawn through a ring
cell's inside is not seen by this comparison. The built-in DRC flags it: each cell's keep-out
must cover every obstruction of the LEF (`test/signoff-engine.test.ts` checks this against the
installed LEF), and `test/pad-ring.test.ts` draws a wire on every metal through a pad, a corner
and a filler and requires the keep-out finding. The report says so. A layout without any
of these cells gets the ordinary comparison. The report says the cells were compared as boxes,
and a difference names the kind whose count differs ("sg13g2_IOPadVss: none in the layout, 1
in the schematic.") or the nets that connect differently.

KLayout LVS has no such option without editing the foundry's deck (IHP's `sg13g2.lvs` takes
only its listed `-rd` variables: `no_net_names`, `spice_comments`, `net_only`,
`layout_netlist`, `ignore_top_ports_mismatch`, `implicit_nets`, `top_lvl_pins`,
`combine_devices`, `purge`, `purge_nets`, `purge_devices`, `no_simplify`, `no_series_res`,
`no_parallel_res`, `disable_tap_extraction`). On a chip, its job compares the core alone first
(`core_lvs.lvsdb`, the package's own variables) and then the full chip; the report gives the
core's result and how many of the chip's device differences lie inside the foundry's cells, and
it is never clean unless the full chip matched. DRC findings that lie wholly inside a foundry
cell the layout places are labelled with that cell (`SignoffFinding.foundryCell`, "Inside the
foundry's cell ...") and counted apart from the user's own; they still make the check unclean.

`signoff.klayoutLvs.models` maps a schematic subcircuit name to the element letter the
deck's reader expects (IHP: `ptap1` and `ntap1` are written as `R` so the reader keeps the
CDL's substrate ties).

`signoff.klayoutLvs.mergedTies` names the ring cells' tie devices (IHP: `["ptap1", "ntap1"]`).
Where ring cells abut, IHP's deck extracts their substrate ties as one merged device, placed in
one of them, whose perimeter is measured over the merged shape and so is not the CDL's per-cell
value; which cells merge depends on the ring. On a chip, a difference in such a device inside a
ring cell passes when a schematic tie of the same class (and multiplier) has its area within
1 %, whatever the arrangement; a tie with no such partner, or one outside the ring cells, fails.

What each part does with a chip (`LayoutCell.chip`): the core is a placed cell (`CORE`), and
the cell's layout is the chip, saved with the project (Remove puts the core back). Built-in
LVS compares the core with the schematic and checks the ring's wiring (`core/chip-ring.ts`:
every pad's core-side pin reaches the core pin of its net, no wire joins two nets). The pad
cells join their bond pad to their core-side pin for extraction and the ratsnest. Density and
fill use the die. The tapeout precheck checks the supply and ground pads, and the pad ring and
seal ring against what the shuttle expects (`ShuttleTemplate.finishing`: provided by the
shuttle, required, or ask): a missing ring fails where it is required, warns where it is ask, and a ring
fails where the shuttle provides one. Export writes one structure per ring cell, the bond pads and the
seal ring; the foundry decks get the GDS flattened with the pads as the foundry's cells.

#### Recorded findings inside foundry cells (`cells.<id>.foundryFindings`)

Some findings of a deck inside a foundry cell are the foundry's own: IHP's KLayout LVS extracts
the core ground pad's antenna diode at an area its CDL rounds. A package records those per cell
and per check, exactly (merged substrate ties are matched by area instead: `mergedTies` above);
the `drc-magic` record below shows the form, by rule and box:

```json
"io_vdd": { "...": "...",
  "foundryFindings": {
    "drc-magic": { "findings": [{ "rule": "Can't overlap those layers", "box": [0, 65000, 340, 87330] }, { "rule": "Can't overlap those layers", "box": [79665, 65000, 80000, 87330] }],
                   "note": "Where it was recorded, and why it is the foundry's own" },
    "lvs-klayout": { "devices": [{ "device": "dantenna", "layout": { "A": 35.0028, "P": 58.08, "m": 2 }, "schematic": { "A": 35.003, "P": 58.08, "m": 2 } }],
                     "note": "..." } } }
```

`findings` are boxes in the cell's own coordinates (nm, as drawn for the south side); a run
passes a placement only when it finds exactly those there, each once (the box turned with the
placement; `cellLocalBox`), and nothing else inside or outside the cell. `devices` are KLayout
LVS device differences inside a placement: the class (`dantenna`) with the layout's values (as
extracted, inside that placement) and the schematic's values, matched exactly (relative 1e-9);
a chip whose core compares clean and whose every device difference is one of those records is
clean, the net differences KLayout lists alongside following from them, and the report says
so. Any other difference, a record not found, or a count that differs fails with expected
against found. The records hold for the arrangement the note names (IHP: the inverter test
ring); another arrangement that changes them fails, and its findings must be reviewed before
they are recorded. A finding that comes from how a tool reads the cells' hierarchy rather than
from their geometry is better avoided than recorded (`lvsBlackBox.magicFlatten` above).

#### Shuttle harnesses (`harnesses`)

When the shuttle provides the pads (Tiny Tapeout on SKY130 and GF180MCU, Caravel's analog user
project area on SKY130), the core is placed
in the shuttle's user area instead of a pad ring (`core/harness.ts`; Layout → Chip → Harness,
`node tools/cli.ts harness`, MCP `harness`). The package declares the area as the shuttle's own
template file does, and names that file:

```json
"harnesses": {
  "tt-analog-1x2": {
    "label": "Tiny Tapeout analog tile (1 × 2)", "shuttles": ["tinytapeout"],
    "source": { "file": "harness/tech/sky130A/def/analog/tt_analog_1x2.def", "url": "https://raw.githubusercontent.com/TinyTapeout/tt-support-tools/<commit>/tech/sky130A/def/analog/tt_analog_1x2.def" },
    "die": [0, 0, 161000, 225760],
    "pins": [{ "name": "clk", "layer": "MET5", "box": [143830, 224760, 144130, 225760], "direction": "input" }, "..."],
    "power": [{ "net": "VGND", "use": "ground" }, { "net": "VPWR", "use": "power" }],
    "analogPrefix": "ua[",
    "route": { "horizontal": "MET4", "vertical": "MET5", "width": 400, "spacing": 400, "margin": 2000 },
    "requirements": ["The shuttle's own rules, for the notes and the precheck"],
    "stripes": { "layer": "MET5", "width": 2000, "minWidth": 1200, "inset": 5000, "reach": 10000, "spacing": 1000, "source": "Where the shuttle states the rule" },
    "tie": { "net": "VGND", "pins": ["uo_out[", "uio_out[", "uio_oe["], "source": "..." },
    "analogUsable": 6,
    "forbiddenLayers": [],
    "submission": {
      "topPrefix": "tt_um_",
      "files": { "gds": "gds/{top}.gds", "lef": "lef/{top}.lef", "verilog": "src/project.v", "info": "info.yaml", "doc": "docs/info.md" },
      "supplyDirection": "input",
      "clockPin": "clk",
      "info": ["yaml_version: 6", "project:", "  top_module: \"{top}\"", "..."],
      "doc": ["## How it works", "{description}", "..."],
      "source": "..."
    }
  }
}
```

| Field | Meaning |
|---|---|
| `label`, `shuttles` | What the app calls it, and the precheck templates (`SHUTTLE_TEMPLATES`) it is the user area of. |
| `source` | The template file below the installed `tech` folder and its pinned URL. A `files` source installs it with its hash in `sources.lock.json`, and setup then compares the declared frame with it (`harnessFrameProblems`: the outline, each pin's layer, rectangle and direction, the supplies) and fails on any difference. `snap` (nm, optional) rounds the template's coordinates to that grid first, for a template whose numbers are a rounding step off the shuttle's own layout (Caravel's DEF is up to 1 nm off the 10 nm grid its LEF and Magic layout are on). |
| `die`, `pins` | The area's outline and every pin of the template (DEF `PINS`, placed with their orientation, nm), on the layout layer the template's layer name maps to through `layout.layers[*].name` (SKY130's `met4` is `MET5`, `li1` being `MET1`). A pin the template draws at several places is declared once per place under the same name (the shuttle joins them; a connection is wired to the first, a supply to the place nearest the wired signal pins, and one place that reaches the core is enough for the wiring check). A pin may reach past the outline, as the template draws it. |
| `top` | The top cell's name when the shuttle fixes it (Caravel places `user_analog_project_wrapper`); placing names the top cell so, and any other name is a `name` problem. |
| `power` | The supply and ground nets: those the template names without geometry (DEF `SPECIALNETS`), or names of pins of the frame when the shuttle hands the supplies over there. The core's supply and ground are brought out under these names: wired to the frame's pin of that name (like a signal, at `route.width`), as stripes when `stripes` is given, else as pins on the core's own rails. The first power and the first ground are the ones suggested. |
| `analogPrefix` | Pins meant for analog signals; the suggestion wires the core's signal ports to them first. |
| `route` | The wiring from pin to core, as for a pad ring: tracks on `horizontal` and `vertical` at `width` and `spacing`, starting `margin` outside the core. |
| `requirements` | The shuttle's own rules a person checks (the analog path's limits, running the shuttle's precheck); shown in the notes. |
| `stripes` | The supply stripes the shuttle takes power from: one per `power` net, vertical on `layer`, `width` wide (the shuttle accepts `minWidth`), from `inset` above the bottom edge to `inset` below the top (the shuttle asks for within `reach` of each), `spacing` from other wiring. They are drawn beside the core, clear of the wired pins, joined to the core's supply pins on the route layers, and are the only supply pins. |
| `tie` | Frame pins (names starting with one of `pins`) the shuttle wants tied to `net` when unused: each is wired to a bus joined to that net's stripe. The tied pins keep their pin shapes but carry no label, so the decks do not see one port under many names. |
| `analogUsable` | How many analog pins the shuttle connects to pads: the first ones, wired in order without gaps. Left out, any of them may be wired. |
| `forbiddenLayers` | Layers the shuttle keeps for itself (its power grid). |
| `emptyLayout` | The shuttle's own empty layout of the area (GDSII, gzipped or not), which its precheck XORs with the design outside the outline: `file` below the installed `tech` folder and its pinned `url` (a `files` source installs it), `reach` (nm), how far past the outline it draws the metal of each frame pin that ends on the outline, `pins`, the pin shapes it draws that the template leaves out (on other layers; drawn like `pins`), and `source`, where the file comes from. Placing draws both (`framePins`: the pin and its label where the template puts them, the metal as the empty layout draws it), so the design is the empty layout there. Setup compares the frame with the file rectangle for rectangle (`emptyLayoutProblems`: every shape on a layer the frame uses, and any shape outside the outline) and fails on any difference. |
| `submission` | What the shuttle's project repository takes (`core/harness-submission.ts`): the top cell's required name prefix (`topPrefix`, left out when `top` fixes the name), the paths of the GDS, LEF, Verilog black box, project description, documentation and LVS netlist (`files.spice`: a `.subckt` of the top cell with every frame pin a port, the core's nets under the pins' names, the layout's dummy transistors added, `harnessNetlist` in `core/tapeout.ts`; `{top}` stands for the top cell), the supplies' direction in the black box, the ports' order (`ports`, by bus or pin name, as the shuttle's wrapper lists them; the netlist's header has each bus's bits from the highest down, `harnessPortBits`), a Verilog macro the black box puts the supplies under (`powerGuard`), the pins the submission can configure (`wirable`, by name prefix: wiring any other frame pin is a `pins` problem), the pads' power-on modes (`gpio`: `{gpio:<n>}` in `text` is `wired` when the design wires one of `pads[n]`, else `unwired`; two pins of one pad on different nets is a `pins` problem), more files (`text`: path -> lines), the frame's clock pin (`clockPin`), and the description's and documentation's templates (`{top}`, `{title}`, `{author}`, `{description}`, `{analogPins}`, `{clockHz}`: the clock's frequency when the design wires `clockPin` (given, else the periodic source the cell's test bench drives that net with), else 0, `{pinTable}`, `{howToTest}`, `{externalHardware}`, `{pin:a|b}`: what the design uses the first wired of those pins for). |

Placing draws the outline, every pin of the frame where the template puts it, the wiring of the
chosen pins to the core and the core's supply pins under the template's names, and keeps the
choice in `LayoutCell.harness`; the built-in LVS compares the core and checks the wiring
(`checkHarnessWiring`: opens, shorts, missing), and the foundry decks get the schematic with
the core's nets named as the harness wires them (`harnessCircuit`). The precheck has a
`harness` item for a shuttle whose area the package declares; it fails, with what to do, on what
the shuttle's own precheck would reject that the layout already shows (`harnessSubmissionProblems`:
the top cell's name, the stripes, the analog pins wired, forbidden layers, floating outputs, cell
names, shapes outside the area). `cli export --format tapeout --unpack` (MCP
`build_tapeout_bundle`) writes the `submission` files, and `node tools/tt-precheck.ts run <folder>
--pdk <id>` runs Tiny Tapeout's own precheck on them.

SKY130 also declares `caravel-analog`, the Caravel harness's analog user project area
(2920 × 3520 µm, 678 pin places, from `def/user_analog_project_wrapper.def` of
github.com/efabless/caravel at a pinned commit): `gpio_analog[17:0]` are the pins suggested for
signals (they reach a GPIO pad; `io_analog[10:0]` go to bare pads with no ESD protection), the
supplies `vccd1`/`vssd1` (1.8 V), `vdda1`/`vssa1` (3.3 V) and the second pairs are pins of the
frame, and the top cell is `user_analog_project_wrapper`. It declares no `stripes` or `tie`. Its
`emptyLayout` is ChipFoundry's `user_analog_project_wrapper_empty.gds.gz` (caravel-lite at a pinned
commit): each pin ending on the outline reaches 4 µm past it, and `io_analog[4:6]` are drawn on met4
and met5 too. Its `submission` is the layout of caravel_user_project_analog: the GDS, LEF, the
wrapper's black box (`verilog/rtl/user_analog_project_wrapper.v`, its ports in the wrapper's order,
the supplies under `USE_POWER_PINS`), `verilog/rtl/user_defines.v` (a pad the design wires through
`gpio_analog` or `gpio_noesd` is `GPIO_MODE_MGMT_STD_ANALOG`, every other one an input without pull;
the `io_analog` pads are not configured), the LVS netlist `xschem/user_analog_project_wrapper.spice`,
`lvs/user_analog_project_wrapper/lvs_config.json` and a README; only the analog pins may be wired
(`wirable`). `node tools/cf-precheck.ts run <folder>` runs ChipFoundry's own precheck (mpw_precheck)
on them. A long wire from a pin to a bare gate is an antenna finding of the built-in
DRC; place the core beside that pin (`at`) or give the net a diode. GF180MCU declares no Caravel
area: upstream has only the digital `user_project_wrapper` for it (no analog wrapper), whose
supplies are multi-layer power rings a pin frame cannot hold, and the package lists no Caravel
shuttle.

#### Standard-cell library (`stdCells`)

Optional; it offers the foundry digital flow (docs/digital-foundry-flow.md). Lengths in nm, files
below the installed `tech` folder, layers are layout layer names:

```json
"stdCells": {
  "libraryName": "...", "librelane": { "pdk": "..." }, "site": { "name": "...", "width": 460, "height": 2720 },
  "pinAccessLayer": "MET1", "accessViaLayer": "VIA1", "firstRouteLayer": "MET2",
  "routeLayers": [{ "layer": "MET2", "direction": "H", "pitch": 340, "width": 140, "offset": 170 }],
  "defaultMaxRouteLayer": "MET4",
  "powerGrid": { "railLayer": "MET2", "railWidth": 480, "strapLayers": ["MET4"], "strapWidth": 1600, "strapPitch": 50000, "vddName": "...", "vssName": "...", "bulkVddName": "...", "bulkVssName": "..." },
  "tapPolicy": "periodic", "tapCell": "...", "tapPitchNm": 8000,
  "fillCells": [], "decapCells": [], "delayCells": [], "clockBufferCells": [], "bufferCells": [],
  "nwellHaloNm": 1000, "corners": { "ss": "...", "tt": "...", "ff": "..." },
  "lef": { "tech": "...", "cells": "..." }, "gds": "...", "cdl": "...",
  "qualifiedCells": [], "pinAccessTableHash": "..."
}
```

`librelane` (optional) names the library for LibreLane, so `cli export --format librelane` and the
Digital workspace's Output → LibreLane write a design LibreLane runs on it: `pdk`, LibreLane's PDK
(`sky130A`, `gf180mcuD`, `ihp-sg13g2`), and `scl`, its standard-cell library when it is not
`libraryName`. Without it the export leaves PDK and STD_CELL_LIBRARY out of config.json, with a
note to give them to LibreLane on its command line.

`tapPolicy` is `periodic` (tap cells at most `tapPitchNm` apart), `endcap_and_filltie`
(`endcapLeft`/`endcapRight` at each row end; with `tapCell`, that tie filler at most `tapPitchNm`
from the last tie, the end cap counting as one, in Phase 0 and in `buildPowerGrid` (staggered by
half a pitch on odd rows); without it, the narrowest fill between groups) or `self_tapped`. Give a
pitch above the widest cell, or a row segment between two ties cannot hold it. `flatLvsCells`
(optional) names cells the LVS compares flat instead of whole: their calls in the schematic are
opened up (`inlineSubcktInstances`) and their definitions dropped, so the deck flattens the
layout's cell of that name too (a cell whose devices KLayout's deep mode hoists to the parent,
such as an antenna diode cell whose only devices are well diodes). Also
`tieHiCell`, `tieLoCell`, `antennaDiodeCell`; `tieHiPort` / `tieLoPort` name the output to use when
one tie cell has both (SKY130's `conb_1`: `HI` and `LO`; without them, the only output, else the
output named like hi/lo, `tieCellPort`). The LEF's layer names are resolved through
`layers[*].name`. `core/digital-stdcell.ts` reads the library, builds the pin-access table and the
Phase 0 row qualification layout from it (every candidate cell, decaps and fillers included, in
every orientation between neighbours, with the tap policy, one supply and one ground strap on
`strapLayers[0]` joined to every rail of its net, so the decks see one supply). A pin drawn only on
`firstRouteLayer` (a flop's reset on metal 1) is reached on its own metal with no cut
(`PinAccessPoint.direct`).

Once `qualifiedCells` lists cells, the flow places only those and the role cells
(`usableStdCells`): the library is built from them and the Liberty of each corner cut to them
(`subsetLiberty` in `core/macro-char.ts`), so synthesis maps onto nothing else. Qualify a cell by
running Phase 0 on the real decks: `buildRowQualificationLayout`, then `buildSignoffJob` for each
DRC deck and for LVS with `schematicNetlist` (the library's CDL followed by `layoutStdCellCdl` of the
layout), every one clean. `pinAccessTableHash` is the table's `hash` over the qualified cells.

SKY130 declares `sky130_fd_sc_hd` (the ciel release's tech and cell LEF, SPICE, the
`ss_100C_1v60`, `tt_025C_1v80` and `ff_n40C_1v95` Liberty files, and a GDS subset of the 66
qualified cells), qualified on Magic 8.3.709 DRC, KLayout DRC and Magic + Netgen 1.5.272 LVS by
`test/digital-sky130-engine.test.ts`. IHP SG13G2 declares `sg13g2_stdcell` (from the pinned
IHP-Open-PDK commit: `sg13g2_tech.lef` and `sg13g2_stdcell.lef`, the CDL, the `slow_1p08V_125C`,
`typ_1p20V_25C` and `fast_1p32V_m40C` Liberty files, and a GDS subset of the 53 qualified cells;
`CoreSite` 480 x 3780 nm, pins and rails on Metal1, Metal2 to Metal4 routing, self-tapped), qualified
on Magic DRC, KLayout DRC, Magic + Netgen LVS and KLayout LVS by `test/digital-ihp-engine.test.ts`;
`nand4_1` is left out (no Via1 with its Metal1 end-cap enclosure fits its pin A), and so is an
isolated ground (Magic's tech flags the flops' N-well against diffusion in a P-well over nBuLay,
`nmosi.c`). GF180MCU declares `gf180mcu_fd_sc_mcu7t5v0` (from the ciel release of the pinned
commit: the 5LM/11K (`gf180mcuD`) tech LEF and the cell LEF, the SPICE netlist, the `ss_125C_3v00`,
`tt_025C_3v30` and `ff_n40C_3v60` Liberty files, and a GDS subset of the 61 qualified cells;
`GF018hv5v_mcu_sc7` 560 x 3920 nm, pins and rails on Metal1, Metal2 to Metal4 routing, the bulk pins
`VNW` and `VPW`; `endcap_and_filltie` with `endcap` at the row ends and `filltie` every 28 µm, since
the other cells carry no taps and the deck's DF.13_MV/DF.14_MV want a tap within 15 µm of every
5 V diffusion; `antenna` compared flat), qualified on KLayout DRC and KLayout LVS (the package's two
decks) by `test/digital-gf180-engine.test.ts`. It has no `isolation`: a deep N-well around a
hardened macro fails the KLayout DRC (NW.5_LV/MV, DF.4b_MV, DF.18, DV.1) and LVS, and the
library's cells would need a DNWELL-aware ring the package does not describe.

`isolation` (optional) offers a deep-N-well isolated ground for hardened macros
(`hardenDigitalBlock` with `isolateGround`), so a macro's ground may differ from its parent's:

```json
"isolation": {
  "dnwellGds": [64, 18], "pwellGds": [122, 16],
  "dnwellEnclosureNm": 3000, "nwellRingWidthNm": 2000, "nwellRingOverlapNm": 400,
  "tieNet": "VPWR", "outerSubRingWidthNm": 600, "dnwellSpacingNm": 6300
}
```

The deep N-well is the core outline grown by `dnwellEnclosureNm`, written on `dnwellGds` (and the
isolated P-well marker inside the ring on `pwellGds`). An N-well ring `nwellRingWidthNm` wide
(grown to hold its N+ tap ring when narrower) reaches `nwellRingOverlapNm` inside the deep N-well's
edge and is tied to `tieNet` (default the macro's supply, joined to its strap). With
`outerSubRingWidthNm` and the parent's ground given, a P+ substrate ring goes around it on that
ground. `dnwellSpacingNm` (the deep N-well's spacing to another block's N-well) grows the macro's
N-well halo. The values here are an example, not any foundry's rules. SKY130 has no isolated
P-well layer (the P-well inside the deep N-well is implicit), so it gives `dnwellGds` only.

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

A `"type": "files"` source lists single files under a `baseUrl`; a file may be in a
sub-folder (`rule_decks/metal.rb`). `dest` is `models` for model files and `tech` (or a
folder below it) for the sign-off decks of the `layout` section. Adding a destination, or a
file to a `files` source, to a package later only downloads what is missing (patches apply
only to the files just downloaded).

`patches` (optional, per source) are text edits made after the checksum is verified, for
a deck that needs a small portability fix: `{ "file", "find", "replace", "why" }`. Setup
fails when `find` is no longer in the file, so a patch never silently stops applying.
GF180MCU uses one: its LVS deck's log lines call the Linux-only `pmap`.

`subset` (optional, per source) keeps only some structures of a large GDS library, byte for
byte, after the checksum is verified: `{ "from": "<file in dest>", "to": "<new file>",
"structures": [...], "sha256": "<hex>" }`. The structures they place come along and `from` is
deleted. `also` (optional) names further GDS files of the source the structures place cells
from (a wrapper library over a base library): a structure is taken from the first file that
holds it, the files must share a database unit, and they are deleted too. SKY130 uses it to
keep the four bipolars (83 kB) of `sky130_fd_pr.gds` and, with `also`, the 14 ring cells of
`sky130_ef_io.gds` with what they place from `sky130_fd_io.gds` (23.8 MB of 116 MB), IHP SG13G2
the 13 pad cells (41.7 MB) of `sg13g2_io.gds`. The cut is deterministic (the new library's
date is fixed), so `sha256` pins it: setup fails when the cut does not match (and cuts an
older install again from itself, which gives the same bytes), and every reader checks the file
against it before use, so the pin also covers the compressed copy below. Setup prints the hash
to pin when a subset has none.

The desktop app's bundle (`tools/bundle.ts`) ships every file of a package's `tech/cells`
larger than 1 MB as `<file>.br` (Brotli, quality 11, 16 MB window; the pad library becomes
about 2.0 MB). The readers unpack it on the fly: `readTechFile` in `core/pdk-node.ts` (CLI,
MCP server and its executable, dev backend) and `read_pdk_cell_file` in
`app/src-tauri/src/sim/pdk.rs` (desktop app, whose window then checks the pinned SHA-256). A
package needs nothing extra for this; an uncompressed file next to a `.br` wins.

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

Two optional things per device. `pins` gives the position of each pin on the xschem
symbol (`"pins": { "p": [0, -30], "n": [0, 30], "b": [-20, 0] }`) when it is not where
xschem symbols of that kind usually have it; a pin left out of `pins` gets no label. And
`{net.<pin>}` in `attrs` stands for the net on a pin, for symbols that take a net as an
attribute instead of a pin (IHP's resistors: `body={net.b}`). A device without an entry
is left out of the export, and the app says which.

## What differs between the three packages

| | SKY130 | GF180MCU | IHP SG13G2 |
|---|---|---|---|
| Core supply | 1.8 V | 3.3 V | 1.2 V |
| Default devices | `sky130_fd_pr__nfet_01v8` / `pfet_01v8` | `nfet_03v3` / `pfet_03v3` | `sg13_lv_nmos` / `sg13_lv_pmos` |
| Size units on the SPICE line | bare microns (library sets `scale`) | metres with `u` | metres with `u` |
| Typical corner | `.include` of the 1.8 V transistor files | `.include design.spice` + `.lib sm141064.spice typical` | `.lib cornerMOSlv.lib mos_tt` |
| Init commands | `ngbehavior=hsa`, `skywaterpdk`, `ng_nomodcheck` | `ngbehavior=hsa`, `ng_nomodcheck` | none |
| Model sets | one per transistor family, `nonfet`, `diode_11v0` | `res`, `mim`, `diode`, `bjt` | `moshv`, `res`, `cap`, `hbt`, `dio` |
| Plug-ins | none (BSIM4 is built in) | none (BSIM4 is built in) | `psp103.osdi`, `r3_cmc.osdi` |
| Devices listed | 28 | 39 | 18 |
| First wiring layer (`MET1`) | `li1` (local interconnect) | `Metal1` | `Metal1` |
| Ties | own layer (`tap`) | on `COMP` | on `Activ` |
| N+ implant mask | `nsdm` | `Nplus` | none (N is the default) |
| Sign-off decks | Magic DRC, KLayout DRC, Netgen LVS, Magic antenna | KLayout DRC, KLayout LVS, KLayout antenna and density | Magic DRC, KLayout DRC, Netgen LVS, KLayout LVS, KLayout antenna and density |
| Density limits and fill | none (no density deck among the installed ones) | COMP, Poly2, Metal1–5 | Activ, GatPoly, Metal1–5, TopMetal1–2 |
| Foundry-proven devices | 28 of 28, `res_high_po` and `res_xhigh_po` at every width (0.35 and 0.69 µm too: Magic reads the drawn RPM, `gds maskhints yes`) | 39 of 39 | 21 of 21; Netgen LVS does not compare `sg13_hv_svaricap`, `inductor2` and `inductor3` (`uncompared`), KLayout LVS does |
| Foundry cells (`cells`) | the four bipolars, cut from `sky130_fd_pr.gds` (83 kB), and the 14 cells of a `sky130_ef_io` ring (corner, four bus fillers, the rail-joining slice, two analog pads, core, I/O and analog supply and ground pads), cut from `sky130_ef_io.gds` and `sky130_fd_io.gds` (23.8 MB), with their LEF, CDL and SPICE (1.2 MB) | the ten bipolars, one GDS each from `gf180mcu_fd_pr` (209 kB) | the 13 cells of an `sg13g2_io` ring (corner, five fillers, analog, input, 4 mA output, core and I/O supply pads), cut from `sg13g2_io.gds` (41.7 MB), and their CDL (38.8 kB) |
| Pad ring and seal ring | `padRing` (`sky130_ef_io`: pads with their own bond pad), no seal ring (open_pdks' generator draws it with 45° corners; the ring keeps 6 µm for it); and `harnesses` (Tiny Tapeout's analog tile, `tt_analog_1x2.def`; Caravel's analog user project area, `user_analog_project_wrapper.def`) | none: `harnesses` (Tiny Tapeout's analog tile, `tt_analog_1x2.def`) | `padRing` (`sg13g2_io`, read flat by Magic DRC: `lvsBlackBox.magicFlatten`) and `sealRing` (IHP's seal ring generator), with the core ground pad's recorded KLayout LVS diode |
| Installed size | 28.2 MB (five corners; 9.8 MB before the full device set), + 25.0 MB of I/O cells | 0.8 MB | 0.4 MB + 1.0 MB of plug-ins, + 41.8 MB of I/O cells and 0.4 MB of device cells (`sg13g2_pr`: the HBTs, `pnpMPA` and the ESD diodes) |

## Not in the format yet

- Foundry PCells: GF180MCU's `klayout_api_cells` draw no pins or labels, so its devices would need
  their pins picked from the geometry (not done); IHP's MOS and MIM PCells are not used (see
  [Foundry PCells](#foundry-pcells-pcelllibraries-devicesidpcell)). The desktop app does not run
  PCells yet: it opens a saved layout that places them, but does not read `pcells/`, so its Generate
  draws those devices itself and its GDS export and decks refuse such a layout; the CLI, the MCP
  server and the browser build's backend draw, keep and sign them off.

- IHP's `inductor2` and `inductor3` are offered from the PCell's w = 2 µm, but a coil whose inner
  diameter is too small for its crossings is not drawn (the generator says how large to make it);
  `inductor3`'s two halves are not equal in the model (the underpasses' vias lie on one side, as
  drawn).
- Every device of the three packages is marked `signoff` (a package device without it is drawn
  as a placeholder, and its `signoffNote` says which deck fails and on what). IHP's Netgen LVS
  does not compare `sg13_hv_svaricap` (`uncompared`: Magic extracts it as a Verilog-A device that
  Netgen 1.5 skips); its KLayout LVS does. SKY130's `res_high_po` and
  `res_xhigh_po` are offered at 0.35 and 0.69 µm too: Magic DRC reads their drawn RPM (`gds maskhints
  yes`, as Tiny Tapeout's precheck does) instead of growing it from the poly, and every deck passes. IHP's HBTs and ESD diodes are signed off as IHP's own
  cells, compared by Netgen as closed boxes (`lvsBlackBox.fromPins`), with Magic's latch-up
  findings inside the HBT cells declared as IHP's (`foundryFindings`: 4 per `npn13G2`, 5 per
  `npn13G2l` and `npn13G2v`).
- The junction diodes' area: GF180MCU's KLayout LVS deck does not compare a diode's area or
  perimeter (a 2 × 2 µm layout diode matches a 2 × 3 µm schematic one), so its LVS proves the
  diode's kind and nets only; the built-in LVS compares the size.
- A pad ring for GF180MCU: its I/O library (`gf180mcu_fd_io`) is not declared, so the generator
  refuses with what to do (place the core in a shuttle's harness, which provides the pads).
  SKY130's ring offers the analog and supply pads of `sky130_ef_io`, not the digital GPIO
  (`gpiov2`). Tiny Tapeout's analog tile is declared as a harness on SKY130 and GF180MCU, and
  Caravel's analog user project area on SKY130; Caravel's digital `user_project_wrapper` and
  wafer.space's area are not. Seal rings for SKY130 and GF180MCU: no rules declared (SKY130's has
  45° corners, which `sealRing`'s staircase does not draw; the shuttles add them).
- The inside of SKY130's pad cells against their netlist: Netgen compares them as closed boxes
  and the package has no KLayout LVS deck, so no check here opens them.
- Symbols: none of the three packages ships its own yet (each is drawn from its `kind`); a
  package can (`symbols`).
- Devices the packages leave out. SKY130: the 16 V and 20 V extended-drain transistors,
  RF transistors, SRAM and flash cells, the metal-finger (vpp) capacitors, metal
  resistors and inductors. GF180MCU: the MOS capacitors (`cap_nmos_*`, `cap_pmos_*`;
  ngspice 47 rejects the voltage-dependent expression in their models), the 10 V LDMOS
  devices, metal resistors and the eFuse. IHP SG13G2: the MOM and RF MIM capacitors and the
  five-terminal HBTs (they need the `cap_cmomi`, `cap_cmomf` and `psp103_nqs` plug-ins) and
  the Schottky diode. Its MOS varactor `sg13_hv_svaricap` simulates through the `mosvar`
  plug-in (compiled by setup from `verilog-a/mosvar`) but has no layout generator yet. GF180MCU has no ESD
  devices: its pinned models (`sm141064.spice`) have none. SKY130's ESD transistors
  (`esd_nfet_g5v0d10v5`, `esd_pfet_g5v0d10v5`) are `signoff`; the three widest
  `esd_nfet_g5v0d10v5` widths (30.25, 40.31 and 50.99 µm) are `withheld`: with one finger they
  put diffusion more than 15 µm from a substrate tap (latch-up rule LU.2, flagged by Magic DRC
  and the built-in DRC; KLayout's deck does not check it). The ESD PMOS is clean at all eight of
  its widths. IHP SG13G2's ESD diodes are `signoff` (above). The IHP
  diode pairs are wrapped in model-set subcircuits with renamed ports, because a port
  named `VDD` would join the netlist's `.global vdd`.
- Voltage and size limits of the devices other than the core transistors were read from
  the model files and their defaults, not from the design-rule decks.
- Check rules beyond bulk connection, voltage ratings and parameter limits (for example
  isolated-well devices whose bulk may follow the source).
