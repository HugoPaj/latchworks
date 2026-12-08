// The project's hardened digital macros from the app's side: the reply shapes of the backends'
// listMacros / readMacro / writeMacro / importMacro / hardenDigital (app/src/bridge.ts), the
// files of a macro as they cross the bridge, the import of a macro hardened elsewhere run in the
// webview (the desktop app reads the folder, core/digital-macro.ts checks it), and the project's
// `macros` record. Pure: no DOM, no backend.

import {
  importHardenedMacro,
  pickMacroFolderFiles,
  projectMacroEntry,
  type MacroFiles,
  type MacroManifest,
  type MacroSyncState,
  type ProjectMacroRecord,
} from "../../../core/digital-macro.ts";
import type { AddonStatus } from "../../../core/addons.ts";
import { importGds } from "../../../core/gds-import.ts";
import type { LayoutCell } from "../../../core/layout.ts";
import type { Pdk } from "../../../core/pdk.ts";
import type { Project } from "../../../core/model/types.ts";

/** One file of a macro as it crosses the bridge: text, or bytes (the GDS) as base64. */
export type MacroFileData = { text: string } | { base64: string };

export type MacroImportReply =
  | { ok: true; manifest: MacroManifest; entry: ProjectMacroRecord; warnings: string[]; notes: string[]; saved: string | null }
  | { ok: false; error: string; fix: string };

export type HardenDigitalReply =
  | { ok: true; top: string; engine: string; manifest: MacroManifest; entry: ProjectMacroRecord; warnings: string[]; equivalence: "proven" | "failed" | "structural"; saved: string | null }
  | { ok: false; step: string; error: string; fix: string; logTail?: string; cancelled?: boolean };

export interface ImportMacroRequest {
  /** The project folder: the macro goes to its macros/<cell>/. */
  dir: string;
  /** The folder holding the macro hardened elsewhere. */
  source: string;
  pdkId: string;
  cell?: string;
  parentGroundNet?: string;
}

/**
 * One harden request: what `latchworks-mcp --harden` reads on its stdin (tools/harden-request.ts),
 * with the project folder as `dir`. `job` names the run, so `cancel([job])` stops it.
 */
export interface HardenDigitalRequest {
  dir: string;
  pdkId: string;
  /** One Verilog text; used when `verilogFiles` is left out. */
  verilog?: string;
  /** The RTL as files (.v, .sv, .vh, .svh), name → text; headers are inlined where they are included. Wins over `verilog`. */
  verilogFiles?: Record<string, string>;
  job?: string;
  /** The top module; detected when left out. */
  top?: string;
  /** The block's timing constraints (the project's .sdc files); one clock at `clockMHz` when left out. */
  sdc?: string;
  clockMHz?: number;
  utilization?: number;
  maxRouteLayer?: string;
  enableEco?: boolean;
  isolateGround?: boolean;
  dnwellTie?: string;
  parentGround?: string;
  xspice?: boolean;
  sdf?: boolean;
  /** Write macros/<top>/ (default true). */
  save?: boolean;
}

/** A name for one harden run, unique enough to cancel it by. */
export const hardenJobName = (): string => `harden-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export function base64ToBytes(text: string): Uint8Array {
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** The files `writeMacro` takes for a macro: macro.json, the GDS as base64, the text views. */
export function macroWriteFiles(manifest: MacroManifest, files: MacroFiles, extra: { spef?: string; sdf?: string } = {}): Record<string, MacroFileData> {
  const c = manifest.cellName;
  const out: Record<string, MacroFileData> = {
    "macro.json": { text: JSON.stringify(manifest, null, 2) + "\n" },
    [`${c}.gds`]: { base64: bytesToBase64(files.gds) },
    [`${c}.lef`]: { text: files.lef },
    [`${c}.cdl`]: { text: files.cdl },
    [`${c}.lib`]: { text: files.lib },
  };
  if (files.verilog !== undefined && manifest.behavioralVerilogFile) out[manifest.behavioralVerilogFile] = { text: files.verilog };
  if (files.xspice !== undefined && manifest.xspiceModelFile) out[manifest.xspiceModelFile] = { text: files.xspice };
  if (extra.spef !== undefined) out[`${c}.spef`] = { text: extra.spef };
  if (extra.sdf !== undefined) out[`${c}.sdf`] = { text: extra.sdf };
  return out;
}

/**
 * A macro hardened elsewhere, checked against the package from a folder's files (name → text or
 * base64), as `importMacroFolder` in core/digital-harden-node.ts does in Node. Returns the files to
 * write to macros/<cell>/ with the reply.
 */
export function importMacroFromSource(
  source: Record<string, MacroFileData>,
  pdk: Pdk | null,
  opts: { pdkId: string; cell?: string; parentGroundNet?: string },
): { reply: MacroImportReply; write?: Record<string, MacroFileData> } {
  let pick;
  try {
    pick = pickMacroFolderFiles(Object.keys(source), opts.cell);
  } catch (e) {
    return { reply: { ok: false, error: (e as Error).message, fix: "Pick the folder holding the macro's GDS, LEF, CDL and Liberty, then import again." } };
  }
  const text = (name: string) => {
    const f = source[name];
    return "text" in f ? f.text : new TextDecoder().decode(base64ToBytes(f.base64));
  };
  const gdsFile = source[pick.gds];
  const gds = "base64" in gdsFile ? base64ToBytes(gdsFile.base64) : new TextEncoder().encode(gdsFile.text);
  const cfg = pdk?.layout?.stdCells;
  const notes = [
    cfg
      ? `The package's standard-cell CDL (${cfg.cdl}) is not read by the desktop app, so the macro's cells were not checked against it. Check them with node tools/cli.ts import-macro.`
      : `${pdk?.manifest.name ?? opts.pdkId} declares no standard-cell library (layout.stdCells), so no cell of the macro counts as qualified and its masters were not checked against the package's CDL.`,
  ];
  const r = importHardenedMacro({
    cellName: pick.cell,
    pdkId: opts.pdkId,
    gds,
    lef: text(pick.lef),
    cdl: text(pick.cdl),
    lib: text(pick.lib),
    ...(pick.verilog ? { behavioralVerilog: text(pick.verilog) } : {}),
    qualifiedCells: cfg?.qualifiedCells ?? [],
    ...(opts.parentGroundNet ? { parentGroundNet: opts.parentGroundNet } : {}),
    ...(cfg ? { nwellHaloUm: cfg.nwellHaloNm / 1000 } : {}),
    toolchain: { appVersion: typeof __APP_VERSION__ === "string" ? __APP_VERSION__ : "dev" },
  });
  if (!r.ok) return { reply: { ok: false, error: r.error, fix: r.fix } };
  return {
    reply: { ok: true, manifest: r.manifest, entry: projectMacroEntry(r.manifest, r.lef), warnings: r.warnings, notes, saved: null },
    write: macroWriteFiles(r.manifest, r.files),
  };
}

/** How the Foundry tab shows the Yosys that would run, and what to do when there is none. */
export interface YosysStatusView {
  label: string;
  tone: "good" | "warn" | "bad" | null;
  title?: string;
  /** No Yosys at all: why, and what to do. */
  missing?: { error: string; fix: string };
}

/** The Yosys a harden would use (`addonsStatus`'s yosys row): bundled, the add-on, LATCHWORKS_YOSYS or PATH, or missing. */
export function yosysStatusView(status: AddonStatus | null | undefined): YosysStatusView {
  if (status === undefined) return { label: "Checking…", tone: null };
  const version = status?.installedVersion ?? status?.version ?? "";
  const title = status?.program ?? undefined;
  if (status?.program) {
    if (status.source === "bundled") return { label: `Bundled ${version}`.trim(), tone: "good", title };
    if (status.source === "addon") return { label: `Add-on ${version}`.trim(), tone: "good", title };
    if (status.source === "env") return { label: "Custom (LATCHWORKS_YOSYS)", tone: "good", title };
    if (status.source === "path") return { label: "PATH", tone: "good", title };
  }
  return {
    label: "Missing",
    tone: "bad",
    missing: {
      error: status?.problem ?? "No Yosys was found: the copy bundled with Latchworks (resources/yosys) is missing or broken, and no add-on, LATCHWORKS_YOSYS or yosys on PATH stands in.",
      fix: status?.fix ?? "Reinstall Latchworks, or install the Yosys add-on (Help → Add-ons), or set LATCHWORKS_YOSYS to a Yosys of your own.",
    },
  };
}

/** The project with a macro's record set (or removed with null); the rest of `macros` kept. */
export function withProjectMacro(project: Project, cellName: string, entry: ProjectMacroRecord | null): Project {
  const macros = { ...(project.macros ?? {}) };
  if (entry) macros[cellName] = entry;
  else delete macros[cellName];
  const next: Project = { ...project, macros };
  if (!Object.keys(macros).length) delete next.macros;
  return next;
}

/** The badge of each sync state: its words and its status class (`.to-st`). */
export const MACRO_SYNC_BADGE: Record<MacroSyncState, { label: string; tone: "good" | "warn" | "bad" }> = {
  ready: { label: "Ready", tone: "good" },
  can_regenerate: { label: "Can regenerate", tone: "warn" },
  missing_local: { label: "Missing locally", tone: "warn" },
  hash_mismatch: { label: "Hash mismatch", tone: "bad" },
  toolchain_mismatch: { label: "Toolchain mismatch", tone: "bad" },
};

/** Base64 (the backends' `gdsBase64`) to bytes, without Node's Buffer. */
export function base64Bytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** A hardened macro's foundry layout for the Digital canvas: its GDS read onto the package's layout layers, or why it could not be. */
export type MacroLayoutRead = { ok: true; layout: LayoutCell; gds: Uint8Array } | { ok: false; error: string };

/**
 * Reads `macros/<cell>/<cell>.gds` (as `readMacro` with `includeGds` gives it) onto `pdk`'s layout
 * layers with `importGds`. Never throws: a missing or unreadable GDS comes back as `error`, which
 * says what to do.
 */
export function macroLayoutFromGds(cellName: string, gdsBase64: string | undefined, pdk: Pdk): MacroLayoutRead {
  if (!gdsBase64) return { ok: false, error: `macros/${cellName}/ has no ${cellName}.gds, so its layout cannot be shown. Import or harden the macro again.` };
  try {
    const gds = base64Bytes(gdsBase64);
    // The macro's own structure; a file whose top cell is named otherwise falls back to its top cell.
    let read;
    try {
      read = importGds(gds, pdk, { cell: cellName });
    } catch {
      read = importGds(gds, pdk);
    }
    return { ok: true, layout: read.layout, gds };
  } catch (e) {
    return { ok: false, error: `Could not show the layout of macros/${cellName}/${cellName}.gds: ${(e as Error).message} The macro's other views are unaffected; import or harden it again to replace the GDS.` };
  }
}
