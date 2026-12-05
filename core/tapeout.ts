// One-click shuttle tapeout bundle: GDSII, LEF abstract, Liberty timing, SPICE netlists,
// CACE datasheet, Touchstone S-parameters and an HTML / Markdown tapeout datasheet, with a
// precheck and a manifest of SHA-256 hashes, packed into a ZIP.
// Pure and dependency-free: the ZIP writer/reader (STORE, CRC-32) and SHA-256 are written
// here so the bundle is built identically, and synchronously, in Node and in the browser.

import { chipCircuit } from "./chip-parts.ts";
import { harnessSubmission, harnessSubmissionProblems } from "./harness-submission.ts";
import { harnessCircuit } from "./harness.ts";
import { chipCore, padRingCircuit } from "./pad-ring.ts";
import { klayoutElementNetlist, klayoutLvsSchematicNetlist, layoutDummyDevices } from "./signoff-job.ts";
import { runTapeoutPrecheck, shuttleOffered, SHUTTLE_TEMPLATES, type PrecheckOptions, type PrecheckResult, type ShuttleTemplate } from "./digital-flow.ts";
import { layoutArea, layoutToGds, runDrc, type DrcViolation, type GdsExportOptions, type LayoutCell, type LvsReport } from "./layout.ts";
import { writeGds } from "./gds.ts";
import { generateLef, generateLiberty, guessPin, characterizeLibertyAnalytical, type LefDirection, type LefOptions, type LibertyLibrary } from "./macro-char.ts";
import { cellPorts } from "./model/symbols.ts";
import type { Cell } from "./model/types.ts";
import { buildNetlist, type Circuit, type Subcircuit } from "./netlist.ts";
import { lvsNaming, type Pdk } from "./pdk.ts";
import { formatTouchstone, rfResultToTouchstone, summarizeRf, touchstoneToRfResult, type RfResult, type TouchstoneData } from "./touchstone.ts";

// =====================================================================================
// CRC-32, SHA-256
// =====================================================================================

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

/** CRC-32 (IEEE 802.3, as used by ZIP and PNG). */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

const K256 = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

/** SHA-256 of bytes, as lower-case hex. */
export function sha256Hex(bytes: Uint8Array): string {
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const len = bytes.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[len] = 0x80;
  const dv = new DataView(buf.buffer);
  const bits = len * 8;
  dv.setUint32(total - 8, Math.floor(bits / 0x100000000));
  dv.setUint32(total - 4, bits >>> 0);
  const w = new Uint32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + 4 * i);
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K256[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const mj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + mj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }
  return Array.from(h, (x) => x.toString(16).padStart(8, "0")).join("");
}

// =====================================================================================
// ZIP (PKZIP 2.0, STORE)
// =====================================================================================

const enc = new TextEncoder();
const toBytes = (c: string | Uint8Array) => (typeof c === "string" ? enc.encode(c) : c);

function dosTime(d: Date): { time: number; date: number } {
  const year = Math.max(1980, d.getUTCFullYear());
  return {
    time: (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate(),
  };
}

/**
 * Packs files (path -> text or bytes) into a ZIP archive with the STORE method. Paths use "/"
 * and are written as UTF-8. Entries keep the given order; `mtime` defaults to 1980-01-01 so
 * the same files always give the same bytes.
 */
export function packZip(files: Record<string, string | Uint8Array>, opts: { mtime?: Date } = {}): Uint8Array {
  const { time, date } = dosTime(opts.mtime ?? new Date(Date.UTC(1980, 0, 1)));
  const entries = Object.entries(files).map(([name, content]) => {
    const nameBytes = enc.encode(name.replace(/\\/g, "/").replace(/^\/+/, ""));
    const data = toBytes(content);
    return { nameBytes, data, crc: crc32(data) };
  });
  const localSize = entries.reduce((s, e) => s + 30 + e.nameBytes.length + e.data.length, 0);
  const centralSize = entries.reduce((s, e) => s + 46 + e.nameBytes.length, 0);
  if (localSize + centralSize > 0xffffffff || entries.length > 0xffff) throw new Error("Bundle too large for a ZIP without ZIP64");
  const out = new Uint8Array(localSize + centralSize + 22);
  const dv = new DataView(out.buffer);
  let p = 0;
  const offsets: number[] = [];
  for (const e of entries) {
    offsets.push(p);
    dv.setUint32(p, 0x04034b50, true);
    dv.setUint16(p + 4, 20, true); // version needed
    dv.setUint16(p + 6, 0x0800, true); // UTF-8 names
    dv.setUint16(p + 8, 0, true); // STORE
    dv.setUint16(p + 10, time, true);
    dv.setUint16(p + 12, date, true);
    dv.setUint32(p + 14, e.crc, true);
    dv.setUint32(p + 18, e.data.length, true);
    dv.setUint32(p + 22, e.data.length, true);
    dv.setUint16(p + 26, e.nameBytes.length, true);
    dv.setUint16(p + 28, 0, true);
    out.set(e.nameBytes, p + 30);
    out.set(e.data, p + 30 + e.nameBytes.length);
    p += 30 + e.nameBytes.length + e.data.length;
  }
  const cdStart = p;
  entries.forEach((e, i) => {
    dv.setUint32(p, 0x02014b50, true);
    dv.setUint16(p + 4, 20, true); // made by (MS-DOS / FAT, 2.0)
    dv.setUint16(p + 6, 20, true);
    dv.setUint16(p + 8, 0x0800, true);
    dv.setUint16(p + 10, 0, true);
    dv.setUint16(p + 12, time, true);
    dv.setUint16(p + 14, date, true);
    dv.setUint32(p + 16, e.crc, true);
    dv.setUint32(p + 20, e.data.length, true);
    dv.setUint32(p + 24, e.data.length, true);
    dv.setUint16(p + 28, e.nameBytes.length, true);
    dv.setUint16(p + 30, 0, true); // extra
    dv.setUint16(p + 32, 0, true); // comment
    dv.setUint16(p + 34, 0, true); // disk
    dv.setUint16(p + 36, 0, true); // internal attributes
    dv.setUint32(p + 38, 0, true); // external attributes
    dv.setUint32(p + 42, offsets[i], true);
    out.set(e.nameBytes, p + 46);
    p += 46 + e.nameBytes.length;
  });
  dv.setUint32(p, 0x06054b50, true);
  dv.setUint16(p + 4, 0, true);
  dv.setUint16(p + 6, 0, true);
  dv.setUint16(p + 8, entries.length, true);
  dv.setUint16(p + 10, entries.length, true);
  dv.setUint32(p + 12, p - cdStart, true);
  dv.setUint32(p + 16, cdStart, true);
  dv.setUint16(p + 20, 0, true);
  return out;
}

/** Reads a ZIP archive (STORE entries) back into path -> bytes, checking every CRC. */
export function unpackZip(bytes: Uint8Array): Record<string, Uint8Array> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (dv.getUint32(i, true) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new Error("Not a ZIP archive (no end-of-central-directory record)");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const dec = new TextDecoder();
  const out: Record<string, Uint8Array> = {};
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error("Corrupt ZIP central directory");
    const method = dv.getUint16(p + 10, true);
    const crc = dv.getUint32(p + 16, true);
    const csize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = dec.decode(bytes.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + commentLen;
    if (dv.getUint32(local, true) !== 0x04034b50) throw new Error(`Corrupt ZIP local header for ${name}`);
    const lName = dv.getUint16(local + 26, true);
    const lExtra = dv.getUint16(local + 28, true);
    const start = local + 30 + lName + lExtra;
    if (method !== 0) throw new Error(`${name}: compression method ${method} is not supported (only STORE)`);
    const data = bytes.slice(start, start + csize);
    if (crc32(data) !== crc) throw new Error(`${name}: CRC mismatch`);
    if (!name.endsWith("/")) out[name] = data;
  }
  return out;
}

// =====================================================================================
// Bundle
// =====================================================================================

/** Shuttle ids accepted besides those of SHUTTLE_TEMPLATES. */
const SHUTTLE_ALIASES: Record<string, string> = {
  "tiny-tapeout": "tinytapeout",
  tt: "tinytapeout",
  chipfoundry: "caravel",
  efabless: "caravel",
  chipignite: "caravel",
  ihp: "ihp-mpw",
  "wafer-space": "waferspace",
};

/** The shuttle template for an id, alias ("tiny-tapeout", "ihp-mpw", "caravel" / "chipfoundry", ...), or PDK shuttle metadata. */
export function resolveShuttle(id: string | ShuttleTemplate, pdk?: Pdk): ShuttleTemplate {
  if (typeof id !== "string") return id;
  const low = id.toLowerCase();
  const key = SHUTTLE_ALIASES[low] ?? low;
  const t = SHUTTLE_TEMPLATES.find((s) => s.id === key);
  if (t) return t;
  if (pdk) {
    if (low === pdk.id.toLowerCase()) {
      for (const sh of pdk.manifest.tapeout.shuttles) {
        const offered = SHUTTLE_TEMPLATES.find((s) => s.match.test(sh.name) || s.match.test(sh.url));
        if (offered) return offered;
      }
      const fallback = SHUTTLE_TEMPLATES.find((s) => shuttleOffered(s, pdk));
      if (fallback) return fallback;
    }
    for (const sh of pdk.manifest.tapeout.shuttles) {
      if (sh.name.toLowerCase().includes(low) || sh.url.toLowerCase().includes(low)) {
        const offered = SHUTTLE_TEMPLATES.find((s) => s.match.test(sh.name) || s.match.test(sh.url));
        if (offered) return offered;
      }
    }
  }
  throw new Error(`Unknown shuttle "${id}" (known: ${SHUTTLE_TEMPLATES.map((s) => s.id).join(", ")}, tiny-tapeout, chipfoundry)`);
}

export type Deliverable = "gds" | "lef" | "lib" | "spice" | "pex" | "cace" | "rf" | "docs";

export interface SpecSummaryRow {
  name: string;
  unit?: string;
  min?: number | null;
  max?: number | null;
  typ?: number | null;
  worst?: number | null;
  cpk?: number | null;
  status?: "pass" | "fail" | "none" | "unknown" | string;
}

export interface TapeoutBundleInput {
  shuttle: string | ShuttleTemplate;
  pdk: Pdk;
  layout: LayoutCell;
  /** The schematic as a core circuit: written as the SPICE netlist of the cell. */
  circuit?: Circuit;
  /** A ready SPICE netlist (used instead of `circuit`). */
  spice?: string;
  /** Post-layout (PEX) subcircuit. */
  pexSpice?: string;
  caceYaml?: string;
  rf?: RfResult | TouchstoneData;
  /** Liberty timing; an analytical estimate is made when left out. */
  liberty?: LibertyLibrary | string;
  /** LEF text; generated from the layout when left out. */
  lef?: string;
  lefOptions?: LefOptions;
  gdsOptions?: GdsExportOptions;
  drc?: DrcViolation[];
  lvs?: LvsReport | { clean: boolean; opens: string[]; shorts: string[][] };
  /** Results of the foundry's own decks on the layout, for the precheck (`PrecheckOptions.signoff`). */
  signoff?: PrecheckOptions["signoff"];
  designPorts?: string[];
  /** Power and ground net names of this design (the shuttle's when left out). */
  powerNets?: [string, string];
  specs?: SpecSummaryRow[];
  project?: string;
  author?: string;
  description?: string;
  /** ISO time or Date; now when left out. */
  timestamp?: string | Date;
  /** Deliverables to include (all available by default). */
  include?: Partial<Record<Deliverable, boolean>>;
  /** Extra files to add as-is (path -> content). */
  extraFiles?: Record<string, string | Uint8Array>;
  /** The top cell's name in the files (the layout's name when left out); a shuttle harness may require a form (`tt_um_...`). */
  top?: string;
  /** For a core in a shuttle harness: frame pin -> what the design uses it for, written to the shuttle's project description. */
  pinUses?: Record<string, string>;
}

export interface ManifestFile {
  path: string;
  kind: Deliverable | "manifest" | "extra";
  bytes: number;
  sha256: string;
}

export interface TapeoutManifest {
  format: "latchworks.tapeout/1";
  project: string;
  cell: string;
  shuttle: { id: string; name: string; dieWidth: number; dieHeight: number; url: string };
  pdk: { id: string; version: string; name: string; node: string };
  timestamp: string;
  dieArea: { width: number; height: number; areaUm2: number; utilization: number };
  libertySource?: "spice" | "analytical";
  precheck: { pass: boolean; summary: string; items: { id: string; label: string; status: string; detail: string }[] };
  files: ManifestFile[];
}

export interface TapeoutBundleResult {
  /** Path -> contents, manifest.json included. */
  files: Record<string, Uint8Array>;
  zipBytes: Uint8Array;
  manifest: TapeoutManifest;
  precheck: PrecheckResult;
  htmlDatasheet: string;
  markdownReport: string;
  /** Suggested file name of the ZIP. */
  zipName: string;
}

const safe = (s: string) => s.replace(/[^A-Za-z0-9_.-]/g, "_") || "design";

/** The schematic of a circuit as a single `.subckt` (model includes and the testbench left out: sources, probes, loads, off-chip parts). */
export function circuitToSpiceSubckt(circuit: Circuit, pdk: Pdk, ports: string[], name = circuit.name): string {
  // The chip alone: the testbench left out of the cell and of every block, each probe a wire;
  // the supplies and the ground passed to each block as ports (see `globalsAsPorts`); the ground
  // is a port of the cell too when the layout has a pin on it, as its extraction does.
  const chip = globalsAsPorts(chipCircuit(circuit), { ground: true });
  const sub: Subcircuit = { name: safe(name), ports, instances: chip.instances as Subcircuit["instances"] };
  // Devices under the names the PDK's extraction gives them, so the file is what LVS compares a layout with.
  const deck = buildNetlist({ ...chip, name: safe(name), subcircuits: [...(chip.subcircuits ?? []), sub], instances: [], analyses: [] }, lvsNaming(pdk));
  const lines = deck.split("\n");
  const first = lines.findIndex((l) => /^\.subckt\b/i.test(l));
  let last = -1;
  lines.forEach((l, i) => {
    if (/^\.ends\b/i.test(l)) last = i;
  });
  const body = first >= 0 && last >= first ? lines.slice(first, last + 1) : [];
  const globalGround = circuit.ground !== "0" ? [`* ground net "${circuit.ground}" is node 0`] : [];
  return [`* ${safe(name)}: schematic netlist (Latchworks) | PDK ${pdk.id} ${pdk.version}`, `* Device models: include the ${pdk.manifest.name} model library before this file.`, ...globalGround, ...body, ""].join("\n");
}

/**
 * The netlist of a chip with its pad ring, as LVS compares the chip's GDS with: the core as its own
 * `.subckt` (named like the core's GDS structure), the top cell placing it and every ring cell (pads,
 * corners, fillers) as an instance of the foundry's own subcircuit, and those subcircuits copied
 * from the package's pad netlist (the CDL), the substrate threaded through as the decks do.
 */
export function padRingChipSpice(circuit: Circuit, layout: LayoutCell, pdk: Pdk, ports: string[], name = circuit.name): string {
  const core = chipCore(layout);
  const coreName = safe(core.name);
  const corePorts = core.ports;
  const coreText = circuitToSpiceSubckt(circuit, pdk, corePorts, coreName).split("\n").filter((l) => !/^\*/.test(l));
  const ring = padRingCircuit({ format: circuit.format, name: circuit.name, ground: circuit.ground, instances: [], analyses: [] } as Circuit, layout, pdk);
  const net = (n: string) => (n === circuit.ground ? "0" : n);
  const lines = [
    `* ${safe(name)}: schematic netlist of the chip with its pad ring (Latchworks) | PDK ${pdk.id} ${pdk.version}`,
    `* Device models: include the ${pdk.manifest.name} model library before this file. The ring cells' subcircuits are the foundry's (${pdk.layout?.padRing?.netlist ?? "pad netlist"}).`,
    ...coreText.filter((l) => l.trim()),
    ...(ring.rawSubckts ?? []),
    `.subckt ${safe(name)} ${ports.map(net).join(" ")}`,
    `X${safe(layout.chip!.core)} ${corePorts.map(net).join(" ")} ${coreName}`,
    ...ring.instances.map((i) => ("block" in i ? `X${safe(i.id)} ${i.nets.map(net).join(" ")} ${i.block}` : "")).filter(Boolean),
    `.ends ${safe(name)}`,
    "",
  ];
  return lines.join("\n");
}

/**
 * The circuit with each global net (other than ground) a port of every block that uses it, in
 * itself or in a block inside, and passed in by name; no globals left. A netlist written so needs
 * no `.global` line, which LVS tools read differently: Netgen keeps a global net apart from a
 * port of the same name, so a top cell whose supply pin is also global would leave that pin open.
 * With `ground`, the ground (node 0) is passed the same way: Netgen reads a `0` inside each
 * subcircuit as a net of its own, where an extracted layout has the ground as a port.
 */
export function globalsAsPorts(circuit: Circuit, opts: { ground?: boolean } = {}): Circuit {
  const globals = [...(circuit.globals ?? []).filter((g) => g !== circuit.ground), ...(opts.ground ? [circuit.ground] : [])];
  if (!globals.length || !circuit.subcircuits?.length) return circuit;
  type Inst = Circuit["instances"][number];
  const netsOf = (i: Inst): string[] => ("nets" in i && Array.isArray(i.nets) ? i.nets : "conn" in i && i.conn ? Object.values(i.conn as Record<string, string>) : []);
  const byName = new Map(circuit.subcircuits.map((s) => [s.name, s]));
  const uses = new Map<string, string[]>();
  const used = (name: string, trail: string[] = []): string[] => {
    if (uses.has(name)) return uses.get(name)!;
    const s = byName.get(name);
    if (!s || trail.includes(name)) return [];
    const own = new Set(s.instances.flatMap(netsOf));
    for (const i of s.instances) if ("block" in i) for (const g of used(i.block, [...trail, name])) own.add(g);
    const list = globals.filter((g) => own.has(g) && !s.ports.includes(g));
    uses.set(name, list);
    return list;
  };
  const pass = <T extends Inst>(list: readonly T[]): T[] => list.map((i) => ("block" in i && used(i.block).length ? { ...i, nets: [...i.nets, ...used(i.block)] } : i));
  return {
    ...circuit,
    globals: (circuit.globals ?? []).filter((g) => !globals.includes(g)),
    instances: pass(circuit.instances),
    subcircuits: circuit.subcircuits.map((s) => ({ ...s, ports: [...s.ports, ...used(s.name)], instances: pass(s.instances) })),
  };
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const fmtN = (v: number | null | undefined, digits = 4) => (v === null || v === undefined || !Number.isFinite(v) ? "—" : Number(v.toPrecision(digits)).toString());
const kib = (n: number) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KiB` : `${(n / 1048576).toFixed(2)} MiB`);

interface DocContext {
  input: TapeoutBundleInput;
  template: ShuttleTemplate;
  precheck: PrecheckResult;
  manifest: Omit<TapeoutManifest, "files">;
  files: ManifestFile[];
  pins: { name: string; direction: string; use: string; layer: string }[];
  rfLines: string[];
}

function markdownReport(c: DocContext): string {
  const m = c.manifest;
  const L: string[] = [];
  L.push(`# Tapeout datasheet: ${m.cell}`, "");
  L.push(`| | |`, `|---|---|`);
  L.push(`| Project | ${m.project} |`);
  if (c.input.author) L.push(`| Author | ${c.input.author} |`);
  L.push(`| Cell | ${m.cell} |`, `| PDK | ${m.pdk.name} (${m.pdk.id} ${m.pdk.version}, ${m.pdk.node}) |`, `| Shuttle | ${m.shuttle.name} (${m.shuttle.dieWidth} × ${m.shuttle.dieHeight} µm) |`);
  L.push(`| Die area | ${m.dieArea.width.toFixed(2)} × ${m.dieArea.height.toFixed(2)} µm = ${m.dieArea.areaUm2.toFixed(1)} µm² (${(100 * m.dieArea.utilization).toFixed(2)} % of the slot) |`);
  if (m.libertySource) L.push(`| Liberty timing | ${m.libertySource === "analytical" ? "analytical (not SPICE-characterized)" : "spice (SPICE-characterized)"} |`);
  L.push(`| Generated | ${m.timestamp} |`, `| Precheck | ${c.precheck.pass ? "PASS" : "FAIL"}: ${c.precheck.summary} |`, "");
  if (c.input.description) L.push(c.input.description, "");
  L.push(`## Precheck`, "", `| Check | Status | Detail |`, `|---|---|---|`);
  for (const i of c.precheck.items) L.push(`| ${i.label} | ${i.status.toUpperCase()} | ${i.detail.replace(/\|/g, "\\|")} |`);
  L.push("", `## Pins`, "", `| Pin | Direction | Use | Layer |`, `|---|---|---|---|`);
  for (const p of c.pins) L.push(`| ${p.name} | ${p.direction} | ${p.use} | ${p.layer} |`);
  if (c.input.specs?.length) {
    L.push("", `## Specifications`, "", `| Spec | Min | Typ | Max | Worst | Cpk | Status |`, `|---|---|---|---|---|---|---|`);
    for (const s of c.input.specs) L.push(`| ${s.name}${s.unit ? ` (${s.unit})` : ""} | ${fmtN(s.min)} | ${fmtN(s.typ)} | ${fmtN(s.max)} | ${fmtN(s.worst)} | ${fmtN(s.cpk, 3)} | ${(s.status ?? "—").toUpperCase()} |`);
  }
  if (c.rfLines.length) L.push("", `## RF`, "", ...c.rfLines.map((l) => `- ${l}`));
  L.push("", `## Artifacts`, "", `| File | Size | SHA-256 |`, `|---|---|---|`);
  for (const f of c.files) L.push(`| ${f.path} | ${kib(f.bytes)} | \`${f.sha256}\` |`);
  L.push("", `_Generated by Latchworks._`, "");
  return L.join("\n");
}

function htmlDatasheet(c: DocContext): string {
  const m = c.manifest;
  const badge = (s: string) => `<span class="b ${esc(s)}">${esc(s.toUpperCase())}</span>`;
  const row = (cells: string[]) => `<tr>${cells.map((x) => `<td>${x}</td>`).join("")}</tr>`;
  const specs = c.input.specs?.length
    ? `<h2>Specifications</h2><table><thead><tr><th>Spec</th><th>Min</th><th>Typ</th><th>Max</th><th>Worst</th><th>C<sub>pk</sub></th><th>Status</th></tr></thead><tbody>${c.input.specs
        .map((s) => row([esc(s.name + (s.unit ? ` (${s.unit})` : "")), fmtN(s.min), fmtN(s.typ), fmtN(s.max), fmtN(s.worst), fmtN(s.cpk, 3), badge(s.status ?? "none")]))
        .join("")}</tbody></table>`
    : "";
  const rf = c.rfLines.length ? `<h2>RF</h2><ul>${c.rfLines.map((l) => `<li>${esc(l)}</li>`).join("")}</ul>` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(m.cell)} datasheet</title>
<style>
:root { --ink:#1b1f24; --dim:#5b6470; --line:#d9dde3; --bg:#ffffff; --pass:#1f7a3d; --fail:#b3261e; --warn:#9a6700; --skip:#5b6470; }
@media (prefers-color-scheme: dark) { :root { --ink:#e6e9ee; --dim:#9aa3ad; --line:#333a44; --bg:#15181d; --pass:#4cc27a; --fail:#ff6b61; --warn:#e0b341; } }
body { margin:0; background:var(--bg); color:var(--ink); font:14px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif; }
main { max-width:960px; margin:0 auto; padding:24px 16px 48px; }
h1 { font-size:24px; margin:0 0 4px; } h2 { font-size:16px; margin:28px 0 8px; border-bottom:1px solid var(--line); padding-bottom:4px; }
.sub { color:var(--dim); margin:0 0 16px; }
.kv { display:grid; grid-template-columns:max-content 1fr; gap:4px 16px; }
.kv dt { color:var(--dim); } .kv dd { margin:0; }
.wrap { overflow-x:auto; }
table { border-collapse:collapse; width:100%; font-variant-numeric:tabular-nums; }
th, td { text-align:left; padding:4px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
th { color:var(--dim); font-weight:600; }
code { font:12px ui-monospace, SFMono-Regular, Menlo, monospace; word-break:break-all; }
.b { font-size:11px; font-weight:700; padding:1px 6px; border-radius:3px; border:1px solid currentColor; }
.b.pass { color:var(--pass); } .b.fail { color:var(--fail); } .b.warn { color:var(--warn); } .b.skip, .b.none, .b.unknown { color:var(--skip); }
.verdict { font-size:16px; margin:12px 0; }
</style>
</head>
<body>
<main>
<h1>${esc(m.cell)}</h1>
<p class="sub">Tapeout datasheet · ${esc(m.project)} · ${esc(m.shuttle.name)} · ${esc(m.pdk.name)}</p>
<p class="verdict">${badge(c.precheck.pass ? "pass" : "fail")} ${esc(c.precheck.summary)}</p>
${c.input.description ? `<p>${esc(c.input.description)}</p>` : ""}
<dl class="kv">
<dt>Project</dt><dd>${esc(m.project)}</dd>
${c.input.author ? `<dt>Author</dt><dd>${esc(c.input.author)}</dd>` : ""}
<dt>Cell</dt><dd>${esc(m.cell)}</dd>
<dt>PDK</dt><dd>${esc(`${m.pdk.name} (${m.pdk.id} ${m.pdk.version}, ${m.pdk.node})`)}</dd>
<dt>Shuttle</dt><dd>${esc(`${m.shuttle.name}, slot ${m.shuttle.dieWidth} × ${m.shuttle.dieHeight} µm`)}</dd>
<dt>Die area</dt><dd>${m.dieArea.width.toFixed(2)} × ${m.dieArea.height.toFixed(2)} µm = ${m.dieArea.areaUm2.toFixed(1)} µm² (${(100 * m.dieArea.utilization).toFixed(2)} % of the slot)</dd>
${m.libertySource ? `<dt>Liberty timing</dt><dd>${m.libertySource === "analytical" ? "Analytical estimate (not SPICE-characterized)" : "SPICE-characterized"}</dd>` : ""}
<dt>Generated</dt><dd>${esc(m.timestamp)}</dd>
</dl>
<h2>Precheck</h2>
<div class="wrap"><table><thead><tr><th>Check</th><th>Status</th><th>Detail</th></tr></thead><tbody>
${c.precheck.items.map((i) => row([esc(i.label), badge(i.status), esc(i.detail)])).join("\n")}
</tbody></table></div>
<h2>Pins</h2>
<div class="wrap"><table><thead><tr><th>Pin</th><th>Direction</th><th>Use</th><th>Layer</th></tr></thead><tbody>
${c.pins.map((p) => row([esc(p.name), esc(p.direction), esc(p.use), esc(p.layer)])).join("\n")}
</tbody></table></div>
${specs ? `<div class="wrap">${specs}</div>` : ""}
${rf}
<h2>Artifacts</h2>
<div class="wrap"><table><thead><tr><th>File</th><th>Size</th><th>SHA-256</th></tr></thead><tbody>
${c.files.map((f) => row([esc(f.path), kib(f.bytes), `<code>${f.sha256}</code>`])).join("\n")}
</tbody></table></div>
<p class="sub" style="margin-top:24px">Generated by Latchworks. The SHA-256 of each file is also in manifest.json.</p>
</main>
</body>
</html>
`;
}

/**
 * Builds the shuttle submission bundle of a layout: runs the tapeout precheck, writes every
 * deliverable, hashes them into manifest.json and packs everything into a ZIP.
 */
/**
 * The LEF direction of each of a cell's pins, from the schematic's pins (in, out, inout; supplies
 * inout), for `lefOptions.pinDirections`: without it a pin's direction is guessed from its name.
 */
export function cellPinDirections(cell: Cell): Record<string, LefDirection> {
  return Object.fromEntries(cellPorts(cell).map((p) => [p.name, p.dir === "in" ? "INPUT" : p.dir === "out" ? "OUTPUT" : "INOUT"]));
}

export function buildTapeoutBundle(input: TapeoutBundleInput): TapeoutBundleResult {
  const template0 = resolveShuttle(input.shuttle, input.pdk);
  const template: ShuttleTemplate = input.powerNets ? { ...template0, powerNets: input.powerNets } : template0;
  const layout = input.top ? { ...input.layout, name: input.top } : input.layout;
  const pdk = input.pdk;
  const name = safe(layout.name);
  const want = (d: Deliverable) => input.include?.[d] !== false;
  const files: Record<string, Uint8Array> = {};
  const kinds: Record<string, ManifestFile["kind"]> = {};
  const put = (path: string, kind: ManifestFile["kind"], content: string | Uint8Array) => {
    files[path] = toBytes(content);
    kinds[path] = kind;
  };

  const gds = writeGds(layoutToGds(layout, { pdk: input.pdk, ...input.gdsOptions }));
  const drc = input.drc ?? runDrc(layout);
  const precheck = runTapeoutPrecheck({ template, pdk, layout, gds, drc, ...(input.lvs ? { lvs: input.lvs } : {}), ...(input.designPorts ? { designPorts: input.designPorts } : {}), ...(input.signoff ? { signoff: input.signoff } : {}) });

  const [pwr, gnd] = template.powerNets;
  const lefOpts: LefOptions = {
    ...input.lefOptions,
    powerNets: input.lefOptions?.powerNets ?? [...new Set([pwr, ...layout.pins.map((p) => p.name).filter((n) => guessPin(n).use === "POWER")])],
    groundNets: input.lefOptions?.groundNets ?? [...new Set([gnd, ...layout.pins.map((p) => p.name).filter((n) => guessPin(n).use === "GROUND")])],
  };
  // A core in a shuttle harness whose package declares the shuttle's repository: its files, at its paths.
  const sub = layout.harness && pdk.layout?.harnesses?.[layout.harness.id]?.submission && !harnessSubmissionProblems(layout, pdk).length
    ? harnessSubmission(layout, pdk, { top: layout.name, title: input.project ?? layout.name, ...(input.author ? { author: input.author } : {}), ...(input.description ? { description: input.description } : {}), ...(input.pinUses ? { pins: input.pinUses } : {}) })
    : null;
  if (sub) {
    for (const [path, content] of Object.entries(sub.files)) {
      const kind: ManifestFile["kind"] = path === sub.paths.gds ? "gds" : path === sub.paths.lef ? "lef" : path === sub.paths.doc ? "docs" : "extra";
      if (kind === "extra" || want(kind as Deliverable)) put(path, kind, content);
    }
  } else {
    if (want("gds")) put(`gds/${name}.gds`, "gds", gds);
    if (want("lef")) put(`lef/${name}.lef`, "lef", input.lef ?? generateLef(layout, lefOpts));
  }
  let libertySource: "spice" | "analytical" | undefined;
  if (want("lib")) {
    const lib = input.liberty ?? characterizeLibertyAnalytical({ pdk, layout, cellName: name, power: pwr, ground: gnd });
    if (!input.liberty) libertySource = "analytical";
    else if (typeof lib === "string") libertySource = /analytical\s+nldm|not\s+spice-characterized/i.test(lib) ? "analytical" : "spice";
    else libertySource = lib.characterization === "ngspice" ? "spice" : lib.characterization === "analytical" || /analytical/i.test(lib.comment ?? "") ? "analytical" : "spice";
    put(`lib/${name}.lib`, "lib", typeof lib === "string" ? lib : generateLiberty(lib));
  }
  if (want("spice")) {
    const ports = input.designPorts ?? (layout.ports.length ? layout.ports : layout.pins.map((p) => p.net));
    // A core in a harness: its nets under the names of the harness pins they are wired to.
    const circuit = input.circuit && layout.harness ? harnessCircuit(chipCircuit(input.circuit), layout) : input.circuit;
    const spice = input.spice ?? (circuit ? (layout.chip?.pads.length ? padRingChipSpice(circuit, layout, pdk, ports, name) : circuitToSpiceSubckt(circuit, pdk, ports, name)) : undefined);
    if (spice) put(`spice/${name}.spice`, "spice", spice);
    // For a package whose KLayout LVS reads CDL elements: the netlist its deck compares the GDS
    // with, as the sign-off job writes it (blocks opened up, devices as M, R, C, Q, D elements,
    // the ring cells as the foundry's subcircuits, the layout's dummies added). The deck matches a
    // flat layout far better against a flat schematic than against the hierarchy above.
    if (pdk.layout?.signoff?.klayoutLvs?.elements && (circuit || spice)) {
      const cdl = circuit
        ? (() => {
            const ring = layout.chip?.pads.length ? padRingCircuit(circuit, layout, pdk) : circuit;
            const dummies = layoutDummyDevices(circuit, layout, pdk);
            return klayoutLvsSchematicNetlist(dummies.length ? { ...ring, instances: [...ring.instances, ...dummies] } : ring, pdk, name, ports);
          })()
        : klayoutElementNetlist(spice!, pdk);
      put(`spice/${name}.cdl`, "spice", cdl);
    }
  }
  if (want("pex") && input.pexSpice) put(`spice/${name}_pex.spice`, "pex", input.pexSpice);
  if (want("cace") && input.caceYaml) put("cace/cace.yaml", "cace", input.caceYaml);
  const rfLines: string[] = [];
  if (input.rf) {
    const isTs = "matrix" in input.rf;
    const rf = isTs ? touchstoneToRfResult(input.rf as TouchstoneData) : (input.rf as RfResult);
    const s = summarizeRf(rf);
    rfLines.push(`${s.ports}-port S-parameters, ${s.points} points, ${fmtN(s.fmin / 1e9)} – ${fmtN(s.fmax / 1e9)} GHz, Z0 = ${s.z0} Ω`);
    rfLines.push(`Worst return loss ${fmtN(s.minReturnLossDb, 3)} dB, max VSWR ${fmtN(s.maxVswr, 3)}`);
    if (s.minK !== undefined) rfLines.push(`Min Rollett K ${fmtN(s.minK, 3)}, min μ ${fmtN(s.minMu, 3)}`);
    if (want("rf")) put(`rf/${name}.s${rf.ports}p`, "rf", isTs ? formatTouchstone(input.rf as TouchstoneData) : rfResultToTouchstone(rf));
  }
  for (const [p, c] of Object.entries(input.extraFiles ?? {})) put(p, "extra", c);

  const ts = input.timestamp instanceof Date ? input.timestamp.toISOString() : input.timestamp ?? new Date().toISOString();
  const w = (layout.bbox.x2 - layout.bbox.x1) / 1000, h = (layout.bbox.y2 - layout.bbox.y1) / 1000;
  const manifestBase: Omit<TapeoutManifest, "files"> = {
    format: "latchworks.tapeout/1",
    project: input.project ?? layout.name,
    cell: layout.name,
    shuttle: { id: template.id, name: template.name, dieWidth: template.dieWidth, dieHeight: template.dieHeight, url: template.url },
    pdk: { id: pdk.id, version: pdk.version, name: pdk.manifest.name, node: pdk.manifest.node },
    timestamp: ts,
    dieArea: { width: w, height: h, areaUm2: layoutArea(layout), utilization: layoutArea(layout) / (template.dieWidth * template.dieHeight) },
    ...(libertySource ? { libertySource } : {}),
    precheck: { pass: precheck.pass, summary: precheck.summary, items: precheck.items.map((i) => ({ id: i.id, label: i.label, status: i.status, detail: i.detail })) },
  };
  const list = (): ManifestFile[] => Object.entries(files).map(([path, b]) => ({ path, kind: kinds[path], bytes: b.length, sha256: sha256Hex(b) }));

  const pins = (() => {
    const seen = new Map<string, { name: string; direction: string; use: string; layer: string }>();
    for (const p of layout.pins) {
      const nm = p.name || p.net;
      if (!nm || seen.has(nm)) continue;
      const g = guessPin(nm, lefOpts);
      seen.set(nm, { name: nm, direction: g.direction, use: g.use, layer: p.layer });
    }
    return [...seen.values()];
  })();

  // The datasheet lists the hashes of the design files (it cannot list its own).
  const ctx: DocContext = { input, template, precheck, manifest: manifestBase, files: list(), pins, rfLines };
  const html = htmlDatasheet(ctx);
  const md = markdownReport(ctx);
  if (want("docs")) {
    put("docs/datasheet.html", "docs", html);
    put("docs/report.md", "docs", md);
  }
  const manifest: TapeoutManifest = { ...manifestBase, files: list() };
  put("manifest.json", "manifest", JSON.stringify(manifest, null, 2) + "\n");
  const mtime = new Date(ts);
  const zipBytes = packZip(files, { mtime: Number.isNaN(mtime.getTime()) ? undefined : mtime });
  return { files, zipBytes, manifest, precheck, htmlDatasheet: html, markdownReport: md, zipName: `${name}_${template.id}_${pdk.id}_tapeout.zip` };
}
