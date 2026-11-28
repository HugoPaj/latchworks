// PDK package: types and loader. See docs/pdk-package-format.md.
// Nothing outside a package may name a specific PDK, device or model file.

export interface PdkParam {
  label: string;
  unit: string;
  default: number;
  min?: number;
  max?: number;
  step?: number;
  integer?: boolean;
}

export interface PdkDevice {
  id: string;
  kind: "nmos" | "pmos";
  label: string;
  description: string;
  /** Supply domain this device belongs to; key of Pdk.supplies. */
  supply: string;
  pins: { name: string; role: "drain" | "gate" | "source" | "bulk" }[];
  params: Record<string, PdkParam>;
  /** SPICE line template. {name}, {pin.<pin>}, or {<expression over params>}. */
  spice: string;
  ratings: { vgsMax: number; vdsMax: number };
}

export interface PdkPlugin {
  id: string;
  kind: "osdi";
  /** Path below the package's src dir, compiled per platform by the setup tool. */
  source: string;
  compilerArgs: string[];
}

export interface PdkSource {
  type: "tar.zst" | "files";
  url?: string;
  baseUrl?: string;
  files?: string[];
  include?: string[];
  dest: string;
}

export interface Pdk {
  format: string;
  id: string;
  version: string;
  manifest: {
    name: string;
    foundry: string;
    node: string;
    licence: string;
    upstream: string;
    /** Credits the licences of the bundled models ask for; shown in the About dialog. */
    acknowledgements?: string[];
    summary: string;
    goodFor: string[];
    /** Which of the picker's questions this PDK answers: "learning", "tapeout", "analog". */
    intents?: string[];
    tapeout: { possible: boolean; note: string; shuttles: { name: string; url: string }[] };
  };
  supplies: Record<string, { label: string; nominal: number; max: number }>;
  defaultSupply: string;
  /** Which device a generic "nmos"/"pmos" resolves to. */
  defaultDevices: Record<string, string>;
  devices: PdkDevice[];
  simulator: {
    ngspice: {
      minVersion: number;
      /** Commands run before the netlist is parsed (written to .spiceinit). */
      init: string[];
      plugins: PdkPlugin[];
      corners: Record<string, { label: string; lines: string[] }>;
      defaultCorner: string;
      temperature: { default: number; min: number; max: number };
      /**
       * How to switch the models to statistical (Monte Carlo) mode; absent when the
       * bundled models cannot do it. `lines` replace the corner's lines (the run is then
       * not tied to the selected corner); `replace` is applied to whichever lines are used.
       */
      monteCarlo?: { varies: string; lines?: string[]; replace?: [string, string][] };
    };
  };
  /** Optional mapping used by the xschem exporter. */
  xschem?: { cornerCode: string; devices: Record<string, { symbol: string; attrs: string }> };
  rules: {
    bulk: Record<string, { mustConnectTo: "ground" | "supply"; fix: string }>;
  };
  sources: PdkSource[];
}

export function findDevice(pdk: Pdk, ref: string): PdkDevice {
  const id = pdk.defaultDevices[ref] ?? ref;
  const dev = pdk.devices.find((d) => d.id === id);
  if (!dev) throw new Error(`PDK "${pdk.id}" has no device "${ref}"`);
  return dev;
}
