// The foundry digital flow from a project's point of view (Node: CLI, MCP server, tests):
// whether a package can harden at all (`foundryDigitalReadiness`), its standard-cell assets from
// the installed tech folder (`loadStdCellAssets`), RTL to a hardened macro (`hardenRtl`: Yosys
// synthesis, `hardenDigitalBlock`, the Yosys equivalence proof) and a macro hardened elsewhere
// read from a folder (`importMacroFolder`). The contracts are core/digital-*.ts; the macro folder
// is written by `writeMacroDir` (core/digital-macro-node.ts).

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { LayerName } from "./layout-types.ts";
import { METAL_STACK } from "./layout-types.ts";
import { wasmContentSha256 } from "./addons-node.ts";
import { readTechFile, type LoadedPdk } from "./pdk-node.ts";
import type { PdkStdCellConfig } from "./pdk.ts";
import { buildStdCellLibrary, generatePinAccessTable, tieCellPort, usableStdCells, type StdCellLibrary } from "./digital-stdcell.ts";
import { emitStructuralVerilog, powerStrapLayersUpTo, type PnrContext, type PnrTiming } from "./digital-pnr.ts";
import { hardenDigitalBlock, type HardenResult, type IsolateGroundOption } from "./digital-harden.ts";
import { parseLiberty, subsetLiberty, type LibertyLibrary } from "./macro-char.ts";
import type { StaCorner } from "./digital-sta.ts";
import { importHardenedMacro, parseCdlSubckts, pickMacroFolderFiles, type MacroImportResult } from "./digital-macro.ts";
import { asyncResetPorts, defaultSdc, firstVerilogModule } from "./yosys-wasm.ts";
import { librelaneRunViews, poweredVerilogToCdl, type LibrelaneViews } from "./librelane.ts";
import { describeYosys, findYosys, runYosysEquiv, runYosysSynth, YOSYS_MISSING, type YosysEngine } from "./yosys-wasm-node.ts";
import type { YosysStat } from "./yosys-wasm.ts";

/** Why a package cannot harden Verilog yet, with what to do; null when it declares its standard cells. */
export function stdCellsMissing(pdk: Pick<LoadedPdk, "id" | "manifest" | "layout">): { error: string; fix: string } | null {
  if (pdk.layout?.stdCells) return null;
  const name = pdk.manifest?.name ?? pdk.id;
  return {
    error: `${name} has no foundry standard-cell library configured yet (layout.stdCells in its pdk.json): the Phase 0 assets (cell LEF, Liberty per corner, CDL, GDS, qualified cells and pin-access templates) are not set up for this PDK, so Latchworks cannot harden Verilog onto it.`,
    fix: "Import a macro hardened elsewhere instead (`node tools/cli.ts import-macro <projectDir> --dir <macroDir>`), or use the Digital workspace's Instant Preview for an estimate; hardening comes to this PDK once its standard cells are qualified (docs/digital-foundry-flow.md).",
  };
}

/** What the Foundry mode card and the CLI report: the package's standard cells and the Yosys to synthesise with. */
export interface FoundryDigitalReadiness {
  stdCells: boolean;
  library: string | null;
  qualifiedCells: number;
  yosys: { found: boolean; engine: string | null };
  ready: boolean;
  problems: { error: string; fix: string }[];
}

export function foundryDigitalReadiness(pdk: LoadedPdk, engine: YosysEngine | null = findYosys()): FoundryDigitalReadiness {
  const problems: { error: string; fix: string }[] = [];
  const missing = stdCellsMissing(pdk);
  if (missing) problems.push(missing);
  if (!engine) problems.push(YOSYS_MISSING);
  const cfg = pdk.layout?.stdCells;
  return { stdCells: !missing, library: cfg?.libraryName ?? null, qualifiedCells: cfg?.qualifiedCells.length ?? 0, yosys: { found: !!engine, engine: engine ? describeYosys(engine) : null }, ready: problems.length === 0, problems };
}

/** The package's standard-cell library as read from its installed tech folder. */
export interface StdCellAssets {
  cfg: PdkStdCellConfig;
  lib: StdCellLibrary;
  context: PnrContext;
  cellLef: string;
  cdl: string;
  liberty: { ss: string; tt: string; ff: string };
  corners: StaCorner[];
}

/** Reads `layout.stdCells`' files; throws, saying what to do, when the package declares none or a file is not installed. */
export function loadStdCellAssets(pdk: LoadedPdk): StdCellAssets {
  const missing = stdCellsMissing(pdk);
  if (missing) throw new Error(`${missing.error} ${missing.fix}`);
  const cfg = pdk.layout!.stdCells!;
  const read = (file: string) => {
    const bytes = readTechFile(pdk, file);
    if (!bytes) throw new Error(`${pdk.manifest?.name ?? pdk.id}'s standard-cell file ${file} is not installed (looked in ${join(pdk.dataDir, "tech")}). Run \`npm run setup\` (or reinstall the app) to fetch the package's files, then run again.`);
    return new TextDecoder().decode(bytes);
  };
  const cellLef = read(cfg.lef.cells);
  // Once the package qualified its cells, the flow (synthesis included: the Liberty is cut to them) uses only those.
  const usable = usableStdCells(cfg);
  const lib = buildStdCellLibrary(cellLef, cfg, pdk, usable ? { cells: usable } : {});
  const pinAccess = generatePinAccessTable(lib, pdk);
  const cut = (text: string) => (usable ? subsetLiberty(text, usable).text : text);
  const liberty = { ss: cut(read(cfg.corners.ss)), tt: cut(read(cfg.corners.tt)), ff: cut(read(cfg.corners.ff)) };
  const parsed: Record<"ss" | "tt" | "ff", LibertyLibrary> = { ss: parseLiberty(liberty.ss), tt: parseLiberty(liberty.tt), ff: parseLiberty(liberty.ff) };
  const corners: StaCorner[] = (["ss", "tt", "ff"] as const).map((c) => ({ name: c, libraries: [parsed[c]] }));
  return { cfg, lib, context: { lib, pdk, pinAccess }, cellLef, cdl: read(cfg.cdl), liberty, corners };
}

let appVersionCache: string | null = null;
/**
 * This checkout's or app's version, for the manifest's toolchain: LATCHWORKS_APP_VERSION (the MCP
 * server's single executable sets it to the version it was built from, tools/build-mcp.ts), else
 * app/package.json's.
 */
export function appVersion(): string {
  if (process.env.LATCHWORKS_APP_VERSION) return process.env.LATCHWORKS_APP_VERSION;
  if (appVersionCache) return appVersionCache;
  try {
    appVersionCache = String(JSON.parse(readFileSync(new URL("../app/package.json", import.meta.url), "utf8")).version ?? "dev");
  } catch {
    appVersionCache = "dev";
  }
  return appVersionCache;
}

export interface HardenRtlOptions {
  pdk: LoadedPdk;
  /** RTL files, name → text. */
  verilog: Record<string, string>;
  top?: string;
  /** SDC text; default one clock on `clockPort` at `clockMHz`. */
  sdc?: string;
  clockMHz?: number;
  clockPort?: string;
  utilization?: number;
  maxRouteLayer?: LayerName;
  eco?: boolean;
  /** Prove the routed netlist against the RTL with Yosys (default true). */
  equivalence?: boolean;
  /**
   * Keep the macro's ground apart from the parent's in a deep N-well (the package's
   * `layout.stdCells.isolation`; refused, saying what to do, on a package without it).
   */
  isolateGround?: IsolateGroundOption;
  /** Also write the block's event-driven XSPICE model (`files.xspice`, `<top>.xspice.cir`). */
  xspice?: boolean;
  /** Fanout limit ABC buffers to during synthesis (`buffer -N`); the pre-route repair still checks it. */
  maxFanout?: number;
  engine?: YosysEngine | null;
  /** Assets already loaded (tests). */
  assets?: StdCellAssets;
}

export type HardenRtlResult =
  | { ok: false; step: string; error: string; fix: string; log?: string; harden?: HardenResult; stat?: YosysStat | null }
  | { ok: true; top: string; engine: string; stat: YosysStat | null; synthJson: string; harden: HardenResult & { macro: NonNullable<HardenResult["macro"]> }; equivalence: { ran: boolean; equivalent: boolean; log?: string }; warnings: string[] };

/**
 * The Yosys a macro's toolchain records: a WebAssembly Yosys's content hash, measured from its
 * files (`wasmContentSha256`), so the add-on and the bundled copy of one release stamp the same;
 * a native Yosys as `native:<version>`, which no other computer can claim to reproduce
 * (`evaluateMacroSyncState` never regenerates from it).
 */
export function yosysToolchainStamp(engine: YosysEngine): string {
  if (engine.kind === "wasm") return wasmContentSha256(engine.info.dir);
  return `native:${engine.version ?? "unknown"}`;
}

/** RTL to a hardened macro: Yosys synthesis, `hardenDigitalBlock`, and Yosys' equivalence proof of the result. */
export async function hardenRtl(o: HardenRtlOptions): Promise<HardenRtlResult> {
  const missing = stdCellsMissing(o.pdk);
  if (missing) return { ok: false, step: "library", ...missing };
  const engine = o.engine === undefined ? findYosys() : o.engine;
  if (!engine) return { ok: false, step: "synthesis", ...YOSYS_MISSING };
  let assets: StdCellAssets;
  try {
    assets = o.assets ?? loadStdCellAssets(o.pdk);
  } catch (e) {
    return { ok: false, step: "library", error: (e as Error).message, fix: "Install the package's standard-cell files, then run again." };
  }
  const { cfg } = assets;
  const allRtl = Object.values(o.verilog).join("\n");
  const top = o.top ?? firstVerilogModule(allRtl);
  if (!top) return { ok: false, step: "synthesis", error: "The Verilog defines no module.", fix: "Give the RTL of the block (module … endmodule), or name the top with --top." };
  const tie = (cell: string | undefined, v: "0" | "1") => {
    const m = assets.lib.cells.find((c) => c.name === cell);
    return m ? tieCellPort(m, v, cfg) : undefined;
  };
  const synth = await runYosysSynth({
    verilog: o.verilog,
    top,
    liberty: assets.liberty.tt,
    ...(cfg.tieHiCell ? { tieHiCell: cfg.tieHiCell, tieHiPort: tie(cfg.tieHiCell, "1") ?? "HI" } : {}),
    ...(cfg.tieLoCell ? { tieLoCell: cfg.tieLoCell, tieLoPort: tie(cfg.tieLoCell, "0") ?? "LO" } : {}),
    ...(o.maxFanout !== undefined ? { maxFanout: o.maxFanout } : {}),
    engine,
  });
  if (!synth.ok) return { ok: false, step: "synthesis", error: synth.error, fix: synth.fix, log: synth.log };
  let sdc = o.sdc;
  if (!sdc) {
    const port = o.clockPort ?? (/\binput\b[^;]*\b(clk|clock|CLK)\b/.exec(allRtl)?.[1] ?? "clk");
    sdc = defaultSdc(port, o.clockMHz ?? 50, asyncResetPorts(allRtl, port));
  }
  const timing: PnrTiming = { corners: assets.corners, sdc };
  const maxLayer = o.maxRouteLayer ?? cfg.defaultMaxRouteLayer;
  if (!METAL_STACK.includes(maxLayer)) return { ok: false, step: "floorplan", error: `${maxLayer} is not a metal layer.`, fix: `Give one of ${cfg.routeLayers.map((l) => l.layer).join(", ")}.` };
  const straps = powerStrapLayersUpTo(cfg, maxLayer);
  let harden: HardenResult;
  try {
    harden = hardenDigitalBlock({
      netlist: synth.json,
      context: assets.context,
      timing,
      name: top,
      floorplan: { utilization: o.utilization ?? 0.5, maxRouteLayer: maxLayer, powerStrapLayers: straps },
      ...(o.eco === false ? { enableEco: false } : {}),
      ...(o.isolateGround ? { isolateGround: o.isolateGround } : {}),
      ...(o.xspice ? { xspice: true } : {}),
      cdl: assets.cdl,
      cellLef: assets.cellLef,
      toolchain: { appVersion: appVersion(), yosysAddonSha256: yosysToolchainStamp(engine), ...(cfg.pinAccessTableHash ? { pinAccessTableHash: cfg.pinAccessTableHash } : {}) },
    });
  } catch (e) {
    return { ok: false, step: "harden", error: (e as Error).message, fix: "Fix what it names, then run again.", stat: synth.stat };
  }
  if (!harden.ok || !harden.macro) return { ok: false, step: harden.error?.step ?? "harden", error: harden.error?.reason ?? "Hardening did not finish.", fix: harden.error?.fix ?? "Lower the utilization, then run again.", harden, stat: synth.stat };
  let equivalence: { ran: boolean; equivalent: boolean; log?: string } = { ran: false, equivalent: harden.equivalence?.equivalent ?? false };
  if (o.equivalence !== false) {
    const gate = emitStructuralVerilog(harden.design.netlist);
    const eq = await runYosysEquiv({ top, gold: { files: o.verilog, kind: "rtl" }, gate: { files: { [`${top}_gate.v`]: gate } }, liberty: [assets.liberty.tt], engine });
    equivalence = { ran: true, equivalent: eq.ok, log: eq.log };
    if (!eq.ok) return { ok: false, step: "equivalence", error: eq.error, fix: eq.fix, log: eq.log, harden, stat: synth.stat };
  }
  if (equivalence.ran && equivalence.equivalent) harden.macro.manifest.equivalence = "yosys";
  return { ok: true, top, engine: describeYosys(engine), stat: synth.stat, synthJson: synth.json, harden: harden as HardenResult & { macro: NonNullable<HardenResult["macro"]> }, equivalence, warnings: harden.warnings };
}

const files = (dir: string) => readdirSync(dir).filter((f) => statSync(join(dir, f)).isFile());

/** The macro's files in a folder: `<cell>.<ext>` first, else the only file of that kind (`pickMacroFolderFiles`). */
export function macroFolderFiles(dir: string, cell?: string): { cell: string; gds: string; lef: string; cdl: string; lib: string; verilog: string | null } {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`There is no folder ${root}. Give the folder holding the macro's GDS, LEF, CDL and Liberty.`);
  const p = pickMacroFolderFiles(files(root), cell, root);
  return { cell: p.cell, gds: join(root, p.gds), lef: join(root, p.lef), cdl: join(root, p.cdl), lib: join(root, p.lib), verilog: p.verilog ? join(root, p.verilog) : null };
}

/** Reads a macro hardened elsewhere from a folder and checks it against the package (`importHardenedMacro`). */
export function importMacroFolder(dir: string, pdk: LoadedPdk, opts: { cell?: string; parentGroundNet?: string } = {}): MacroImportResult & { notes: string[] } {
  const f = macroFolderFiles(dir, opts.cell);
  const notes: string[] = [];
  const cfg = pdk.layout?.stdCells;
  let availableCdlSubckts: string[] | undefined;
  if (cfg) {
    const cdl = readTechFile(pdk, cfg.cdl);
    if (cdl) availableCdlSubckts = parseCdlSubckts(new TextDecoder().decode(cdl)).map((s) => s.name);
    else notes.push(`The package's standard-cell CDL (${cfg.cdl}) is not installed, so the macro's cells were not checked against it. Run \`npm run setup\` to check them.`);
  } else notes.push(`${pdk.manifest?.name ?? pdk.id} declares no standard-cell library (layout.stdCells), so no cell of the macro counts as qualified and its masters were not checked against the package's CDL.`);
  const r = importHardenedMacro({
    cellName: f.cell,
    pdkId: pdk.id,
    gds: new Uint8Array(readFileSync(f.gds)),
    lef: readFileSync(f.lef, "utf8"),
    cdl: readFileSync(f.cdl, "utf8"),
    lib: readFileSync(f.lib, "utf8"),
    ...(f.verilog ? { behavioralVerilog: readFileSync(f.verilog, "utf8") } : {}),
    qualifiedCells: cfg?.qualifiedCells ?? [],
    ...(availableCdlSubckts ? { availableCdlSubckts } : {}),
    ...(opts.parentGroundNet ? { parentGroundNet: opts.parentGroundNet } : {}),
    ...(cfg ? { nwellHaloUm: cfg.nwellHaloNm / 1000 } : {}),
  });
  return { ...r, notes };
}

/** The `final/` folder of a LibreLane run given as the run (`runs/<tag>`), its `final/`, or the design folder (its newest run). */
export function librelaneFinalDir(dir: string): string {
  const root = resolve(dir);
  if (!existsSync(root) || !statSync(root).isDirectory()) throw new Error(`There is no folder ${root}. Give the LibreLane run folder (runs/<tag>), its final/ folder, or the design folder.`);
  if (existsSync(join(root, "gds")) && existsSync(join(root, "lef"))) return root;
  if (existsSync(join(root, "final"))) return join(root, "final");
  const runs = join(root, "runs");
  if (existsSync(runs)) {
    const done = readdirSync(runs)
      .map((t) => join(runs, t, "final"))
      .filter((f) => existsSync(f))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (done.length) return done[0];
  }
  throw new Error(`${root} holds no finished LibreLane run (no final/ folder). Give runs/<tag> of a run that finished, then import again.`);
}

const listTree = (root: string, rel = ""): string[] =>
  readdirSync(join(root, rel)).flatMap((n) => {
    const p = rel ? `${rel}/${n}` : n;
    return statSync(join(root, p)).isDirectory() ? listTree(root, p) : [p];
  });

/**
 * A LibreLane run's final views as a macro (`--librelane`): GDS, LEF, the typical corner's Liberty
 * and the powered Verilog netlist written as CDL against the package's standard cells
 * (`poweredVerilogToCdl`), checked by `importHardenedMacro` like any macro folder. `spef` is the
 * nominal extraction, saved beside the macro.
 */
export function importLibrelaneRun(runDir: string, pdk: LoadedPdk, opts: { cell?: string; parentGroundNet?: string } = {}): MacroImportResult & { notes: string[]; spef?: string; final: string; views?: LibrelaneViews } {
  const final = librelaneFinalDir(runDir);
  const views = librelaneRunViews(listTree(final), opts.cell);
  const notes: string[] = [`Read LibreLane's ${views.design} from ${final}: ${views.gds}, ${views.lef}, ${views.lib}, ${views.pnl}${views.spef ? `, ${views.spef}` : ""}.`];
  const cfg = pdk.layout?.stdCells;
  const cellCdl = cfg ? readTechFile(pdk, cfg.cdl) : null;
  if (!cellCdl) throw new Error(cfg ? `The package's standard-cell CDL (${cfg.cdl}) is not installed, so the powered netlist cannot be written as CDL. Run \`npm run setup\`, then import again.` : `${pdk.manifest?.name ?? pdk.id} declares no standard-cell library (layout.stdCells), so a LibreLane netlist on it cannot be checked. Import onto the package the run used.`);
  const cells = parseCdlSubckts(new TextDecoder().decode(cellCdl));
  const cdl = poweredVerilogToCdl(readFileSync(join(final, views.pnl), "utf8"), cells);
  const r = importHardenedMacro({
    cellName: views.design,
    pdkId: pdk.id,
    gds: new Uint8Array(readFileSync(join(final, views.gds))),
    lef: readFileSync(join(final, views.lef), "utf8"),
    cdl,
    lib: readFileSync(join(final, views.lib), "utf8"),
    qualifiedCells: cfg!.qualifiedCells,
    availableCdlSubckts: cells.map((s) => s.name),
    ...(opts.parentGroundNet ? { parentGroundNet: opts.parentGroundNet } : {}),
    nwellHaloUm: cfg!.nwellHaloNm / 1000,
  });
  return { ...r, notes, final, views, ...(views.spef ? { spef: readFileSync(join(final, views.spef), "utf8") } : {}) };
}
