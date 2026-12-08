// One harden request from the app, as the desktop backend (app/src-tauri/src/macros.rs
// `harden_digital`) and the dev backend (tools/dev-backend.ts `hardenDigital`) hand it over:
// a JSON object on the stdin of `latchworks-mcp --harden` (or `node tools/mcp-server.ts
// --harden`), answered with exactly one JSON object on stdout. Both backends run it as a child
// process, so cancelling kills it.
//
//   { projectDir, pdkId?, verilog | verilogFiles, top?, sdc?, clockMHz?, utilization?, maxRouteLayer?, enableEco?,
//     isolateGround?, dnwellTie?, parentGround?, xspice?, sdf?, save? }
//   → { ok: true, top, engine, manifest, entry, warnings, equivalence, worstSlack, saved, ... }
//   | { ok: false, step, error, fix, logTail? }
//
// Exit 0 when ok, 1 when not. Logs (and anything a library prints) go to stderr only.

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { hardenRtl } from "../core/digital-harden-node.ts";
import { macroDir, writeMacroDir } from "../core/digital-macro-node.ts";
import { projectMacroEntry } from "../core/digital-macro.ts";
import type { LayerName } from "../core/layout-types.ts";
import { loadPdk, type LoadedPdk } from "../core/pdk-node.ts";
import { hardenInput, isSafeRtlFileName, isVerilogFile } from "../app/src/model/digital-files.ts";

/** The largest RTL a request may carry. */
export const MAX_RTL_BYTES = 8 * 1024 * 1024;

export interface HardenRequest {
  projectDir: string;
  /** The project's package; read from its project.json when left out. */
  pdkId?: string;
  /** One Verilog text; used when `verilogFiles` is left out. */
  verilog?: string;
  /**
   * The RTL as files, plain name → text (.v, .sv, .vh, .svh): every source goes to Yosys, with
   * the headers' `include`s inlined. Wins over `verilog`.
   */
  verilogFiles?: Record<string, string>;
  /** The top module; detected (the module no other one instantiates) when left out. */
  top?: string;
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

export type HardenReply = ({ ok: true } & Record<string, unknown>) | { ok: false; step: string; error: string; fix: string; logTail?: string; cancelled?: boolean };

const fail = (step: string, error: string, fix: string): HardenReply => ({ ok: false, step, error, fix });
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const pos = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

/** The project folder of a request: an absolute path, no `..`, an existing folder. */
function projectFolder(dir: unknown): string | null {
  if (typeof dir !== "string" || !dir.trim() || dir.includes("\0") || !isAbsolute(dir)) return null;
  if (dir.split(/[\\/]/).includes("..")) return null;
  const abs = resolve(dir);
  try {
    return statSync(abs).isDirectory() ? abs : null;
  } catch {
    return null;
  }
}

/** The RTL of a request: its files (headers inlined) or its one text, checked; or why it cannot be hardened. */
function requestRtl(req: Partial<HardenRequest>): { verilog: Record<string, string>; top?: string } | { error: string; fix: string } {
  const none = { error: "There is no RTL to harden.", fix: "Write the block's Verilog in the Digital workspace, then harden again." };
  const tooBig = { error: "The RTL is larger than 8 MB.", fix: "Harden the block's own Verilog, not a generated netlist." };
  if (req.verilogFiles !== undefined) {
    const files = req.verilogFiles;
    if (!files || typeof files !== "object" || Array.isArray(files)) return { error: "verilogFiles is not a map of file names to text.", fix: "Send verilogFiles as { \"name.v\": \"module …\" }." };
    let size = 0;
    for (const [name, text] of Object.entries(files)) {
      if (!isSafeRtlFileName(name) || !isVerilogFile(name)) return { error: `${JSON.stringify(name)} is not a Verilog file name.`, fix: "Name each RTL file plainly with .v, .sv, .vh or .svh, with no folders." };
      if (typeof text !== "string") return { error: `${name} has no text.`, fix: "Send each file's text as a string." };
      size += text.length;
    }
    if (size > MAX_RTL_BYTES) return tooBig;
    const input = hardenInput(files as Record<string, string>);
    return input ? { verilog: input.verilog, ...(input.top ? { top: input.top } : {}) } : none;
  }
  if (typeof req.verilog !== "string" || !req.verilog.trim()) return none;
  if (req.verilog.length > MAX_RTL_BYTES) return tooBig;
  return { verilog: { "rtl.v": req.verilog } };
}

/** Hardens a request's RTL onto the package's standard cells; with `save` (the default), into macros/<top>/. Never throws. */
export async function hardenRequest(input: unknown): Promise<HardenReply> {
  if (!input || typeof input !== "object") return fail("input", "The harden request is not a JSON object.", "Send one JSON object with projectDir and verilog.");
  const req = input as Partial<HardenRequest> & { dir?: string };
  const root = projectFolder(req.projectDir ?? req.dir);
  if (!root) return fail("input", "The project folder is missing, not absolute, or contains '..'.", "Save the project in a folder (File → Save), then harden again.");
  const rtl = requestRtl(req);
  if ("error" in rtl) return fail("input", rtl.error, rtl.fix);
  if (!req.isolateGround && (str(req.dnwellTie) || str(req.parentGround))) return fail("input", "dnwellTie and parentGround set up an isolated ground.", "Turn on isolateGround, or leave them out.");
  const top = str(req.top) ?? rtl.top;
  try {
    if (top) macroDir(root, top);
  } catch (e) {
    return fail("input", (e as Error).message, "Name the top module with letters, digits and underscores.");
  }
  let pdkId = str(req.pdkId);
  if (!pdkId) {
    try {
      pdkId = JSON.parse(readFileSync(join(root, "project.json"), "utf8"))?.pdk?.id;
    } catch {
      // reported below
    }
  }
  if (!pdkId) return fail("library", `${root} has no project.json naming its PDK.`, "Save the project in this folder, then harden again.");
  let pdk: LoadedPdk;
  try {
    pdk = loadPdk(pdkId);
  } catch (e) {
    return fail("library", (e as Error).message, "Open the project with a PDK this computer has installed, then harden again.");
  }
  const dnwellTie = str(req.dnwellTie), parentGround = str(req.parentGround);
  let r: Awaited<ReturnType<typeof hardenRtl>>;
  try {
    r = await hardenRtl({
      pdk,
      verilog: rtl.verilog,
      ...(top ? { top } : {}),
      ...(str(req.sdc) ? { sdc: req.sdc } : {}),
      ...(pos(req.clockMHz) ? { clockMHz: pos(req.clockMHz) } : {}),
      ...(pos(req.utilization) ? { utilization: pos(req.utilization) } : {}),
      ...(str(req.maxRouteLayer) ? { maxRouteLayer: str(req.maxRouteLayer)!.toUpperCase() as LayerName } : {}),
      ...(req.enableEco === false ? { eco: false } : {}),
      ...(req.isolateGround ? { isolateGround: dnwellTie || parentGround ? { ...(dnwellTie ? { dnwellTieNet: dnwellTie } : {}), ...(parentGround ? { parentGroundNet: parentGround } : {}) } : true } : {}),
      ...(req.xspice ? { xspice: true } : {}),
    });
  } catch (e) {
    return fail("harden", (e as Error).message, "Fix what it names, then harden again.");
  }
  if (!r.ok) return { ok: false, step: r.step, error: r.error, fix: r.fix, ...(r.log ? { logTail: r.log.split("\n").slice(-20).join("\n") } : {}) };
  if (req.sdf && r.harden.sdf === undefined) return fail("sdf", r.warnings.find((w) => w.startsWith("The SDF")) ?? "The SDF was not written.", "Fix the constraints it names, or harden without SDF.");
  const m = r.harden.macro;
  let saved: string | null = null;
  if (req.save !== false) {
    try {
      saved = writeMacroDir(root, m.manifest, m.files, { spef: m.spef, ...(req.sdf && r.harden.sdf !== undefined ? { sdf: r.harden.sdf } : {}) });
    } catch (e) {
      return fail("save", `Could not write macros/${m.manifest.cellName}/: ${(e as Error).message}`, "Check the project folder can be written, then harden again.");
    }
  }
  return {
    ok: true,
    top: r.top,
    engine: r.engine,
    manifest: m.manifest,
    entry: projectMacroEntry(m.manifest, m.lefMacro),
    warnings: r.warnings.slice(0, 20),
    equivalence: r.equivalence.ran ? (r.equivalence.equivalent ? "proven" : "failed") : "structural",
    worstSlack: Object.fromEntries(r.harden.sta.corners.map((c) => [c.corner, { setup: c.checks.setup.wns, hold: c.checks.hold.wns }])),
    synthesis: r.stat,
    saved,
  };
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/**
 * `--harden`: one request on stdin, one JSON reply on stdout, exit 0 when ok and 1 when not.
 * Anything else written to stdout while it runs (a library's progress) goes to stderr, so the
 * reply is the only thing on stdout.
 */
export async function runHardenCommand(): Promise<never> {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = ((chunk: string | Uint8Array, ...rest: unknown[]) => (process.stderr.write as (...a: unknown[]) => boolean)(chunk, ...rest)) as typeof process.stdout.write;
  console.log = (...a: unknown[]) => console.error(...a);
  console.info = console.log;
  let reply: HardenReply;
  try {
    const text = await readStdin();
    let req: unknown = undefined;
    let bad: string | null = null;
    try {
      req = JSON.parse(text);
    } catch (e) {
      bad = (e as Error).message;
    }
    reply = bad !== null ? fail("input", `The harden request is not JSON (${bad}).`, "Send one JSON object with projectDir and verilog on stdin.") : await hardenRequest(req);
  } catch (e) {
    reply = fail("harden", (e as Error).message, "Fix what it names, then harden again.");
  }
  await new Promise<void>((done) => write(JSON.stringify(reply) + "\n", () => done()));
  process.exit(reply.ok ? 0 : 1);
}

