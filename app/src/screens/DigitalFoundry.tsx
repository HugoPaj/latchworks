// The Digital workspace's foundry side: the Macros list of the left panel, the results dock's Foundry tab (whether the PDK can harden Verilog onto
// its own standard cells, which Yosys would run, and the project's macros with
// their live-session sync state) and the Macro tab (a hardened or imported macro's macro.json:
// hash, origin, sync, cells, sign-off, timing, warnings). Harden and Import macro write the
// project's macros/<cell>/ through the backend (app/src/bridge.ts) and record the manifest in
// `Project.macros`, which a live session carries; the desktop app hardens with its bundled
// `latchworks-mcp --harden`, the dev backend with `node tools/mcp-server.ts --harden`, and Cancel
// kills either by the run's job name; the files stay on disk and are matched by hash
// (`evaluateMacroSyncState`, docs/digital-foundry-flow.md). Opening a macro (its row, or a harden
// or import that finishes) reads its real GDS (`readMacro` with `includeGds`) onto the layout
// layers with `importGds`, which the Layout panel shows read-only beside the Instant Preview. The
// dock's tabs lay their sections out side by side (`.dg-cols`), one column each, so a wide dock
// is used across its width.

import { useEffect, useMemo, useState } from "react";
import type { AddonStatus } from "../../../core/addons.ts";
import { inferLocalToolchain, macroManifestProblem, macroSignoffStatus, macroSyncRows, projectMacroEntry, type LocalMacroInfo, type MacroManifest, type MacroSignoffRecord, type MacroSyncRow } from "../../../core/digital-macro.ts";
import { macroLvsChecks, macroSignoffChecks, macroSignoffJobInput, macroSignoffRecordOf, mergeMacroSignoff } from "../../../core/macro-signoff.ts";
import { buildSignoffJob, readSignoffRun, signoffChecks, type SignoffCheck, type SignoffInput, type SignoffReport } from "../../../core/signoff.ts";
import { cancelJob, finishJob, patchJob, queueJobs, wasCancelled } from "../jobs-store.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { backend } from "../bridge.ts";
import { base64Bytes, hardenJobName, localMacroSignoff, MACRO_SIGNOFF_BADGE, MACRO_SYNC_BADGE, macroLayoutFromGds, macroPlaceTargets, withProjectMacro, yosysStatusView, type MacroPlaceTarget } from "../model/macros.ts";
import { layoutActions, useLayout } from "../model/layout-store.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { Dropdown } from "../ui/Dropdown.tsx";
import { Icon } from "../ui/Icon.tsx";
import { useAddonsRevision } from "../ui/Addons.tsx";
import { TreeNote, TreeRow } from "../ui/Tree.tsx";
import { useDigitalFlow, useDigitalRun } from "../ui/digital-bridge.ts";

/** Shows the dock (on `tab`) and, when there is silicon to see, the Layout panel. */
function reveal(tab?: "foundry" | "macro", layout = false) {
  const f = useDigitalFlow.getState();
  f.setBottomOpen?.(true);
  if (layout) f.setRightOpen?.(true);
  if (tab) useDigitalRun.setState({ dockTab: tab });
}

/** Picks a macro.json, checks it is a manifest this version reads, and opens it in the Macro tab. */
export async function pickMacroManifest(): Promise<void> {
  const s = useApp.getState();
  const file = await (await backend()).pickTextFile("Open a macro's macro.json", s.dir ? `${s.dir}/macros` : undefined);
  if (!file) return;
  let manifest: unknown;
  try {
    manifest = JSON.parse(file.text);
  } catch (e) {
    actions.toast(`Could not read ${file.name}: ${(e as Error).message}. Pick the macro.json in macros/<cell>/.`);
    return;
  }
  const problem = macroManifestProblem(manifest);
  if (problem) {
    actions.toast(problem);
    return;
  }
  useDigitalRun.setState({ macro: manifest as MacroManifest });
  reveal("macro");
}

/** Lists the project folder's macros/<cell>/ whenever the folder, the project's macro records or `macrosRev` change. */
export function useLocalMacros(): void {
  const dir = useApp((s) => s.dir);
  const records = useApp((s) => s.project?.macros);
  const rev = useDigitalRun((s) => s.macrosRev);
  useEffect(() => {
    if (!dir) {
      useDigitalRun.setState({ localMacros: null });
      return;
    }
    let live = true;
    void backend()
      .then((b) => b.listMacros(dir))
      .then((list) => live && useDigitalRun.setState({ localMacros: list }))
      .catch(() => live && useDigitalRun.setState({ localMacros: [] }));
    return () => {
      live = false;
    };
  }, [dir, records, rev]);
}

let layoutLoad = 0;

/**
 * Reads macros/<cell>/<cell>.gds and puts its foundry geometry on the Layout panel (Foundry view), opening it.
 * Never throws: a GDS that cannot be read or parsed leaves the canvas as it was and says why in the Macro tab.
 */
export async function loadMacroLayout(cellName: string): Promise<void> {
  const s = useApp.getState();
  const pdk = pdkOf(s.project, s.pdks);
  if (!s.dir || !pdk) return;
  const token = ++layoutLoad;
  useDigitalRun.setState({ macroLayoutLoading: cellName, macroLayoutProblem: null });
  let problem: string;
  try {
    const views = await (await backend()).readMacro(s.dir, cellName, { includeGds: true });
    if (token !== layoutLoad) return;
    // Let the "Loading" state paint before the parse, which runs on this thread.
    await new Promise((r) => setTimeout(r, 0));
    if (token !== layoutLoad) return;
    const read = macroLayoutFromGds(cellName, views?.gdsBase64, pdk);
    if (token !== layoutLoad) return;
    if (read.ok) {
      useDigitalRun.setState({ macroLayout: read.layout, macroGds: read.gds, macroLayoutCell: cellName, macroLayoutLoading: null, macroLayoutProblem: null, canvasView: "foundry" });
      useDigitalFlow.getState().setRightOpen?.(true);
      return;
    }
    problem = read.error;
  } catch (e) {
    if (token !== layoutLoad) return;
    problem = `Could not read macros/${cellName}/${cellName}.gds: ${(e as Error).message} Import or harden the macro again.`;
  }
  useDigitalRun.setState({ macroLayoutLoading: null, macroLayoutProblem: { cellName, error: problem } });
}

const relist = () => useDigitalRun.setState((s) => ({ macrosRev: s.macrosRev + 1 }));

/** Records a macro in the project (one undo step) and opens it in the Macro tab. */
function recordMacro(manifest: MacroManifest, entry: ReturnType<typeof projectMacroEntry>) {
  actions.editProject((p) => withProjectMacro(p, manifest.cellName, entry), `macro-${manifest.cellName}`);
  useDigitalRun.setState({ macro: manifest, macroProblem: null, macroAutoLoaded: true });
  reveal("macro", true);
  relist();
  void loadMacroLayout(manifest.cellName);
}

const NO_FOLDER = { error: "The project is not saved in a folder, so there is no macros/ to write to.", fix: "Save the project (File → Save), then try again." };

/** The RTL a harden takes: every Verilog file (headers inlined by the backend), the constraints and the top module. */
export interface HardenSources {
  verilogFiles: Record<string, string>;
  sdc?: string;
  top?: string;
}

/** Hardens the workspace's RTL files onto the package's standard cells into macros/<top>/ and records it in the project. */
export async function hardenMacro(rtl: HardenSources, clockMHz: number): Promise<void> {
  const s = useApp.getState();
  if (!s.project || useDigitalRun.getState().macroBusy) return;
  if (!s.dir) return void useDigitalRun.setState({ macroProblem: NO_FOLDER });
  const job = hardenJobName();
  useDigitalRun.setState({ macroBusy: "harden", hardenJob: job, macroProblem: null });
  try {
    const r = await (await backend()).hardenDigital({ dir: s.dir, pdkId: s.project.pdk.id, verilogFiles: rtl.verilogFiles, ...(rtl.sdc ? { sdc: rtl.sdc } : {}), ...(rtl.top ? { top: rtl.top } : {}), clockMHz, job });
    if (!r.ok && r.cancelled) return void actions.toast("Hardening cancelled. Nothing was written to macros/.");
    if (!r.ok) return void useDigitalRun.setState({ macroProblem: { error: r.error, fix: r.fix } });
    recordMacro(r.manifest, r.entry);
    actions.toast(`Hardened ${r.top} into macros/${r.top}/${r.equivalence === "failed" ? "; its equivalence proof failed, see the Macro tab" : ""}.`);
  } catch (e) {
    useDigitalRun.setState({ macroProblem: { error: `Hardening did not finish: ${(e as Error).message}`, fix: "Harden again." } });
  } finally {
    useDigitalRun.setState({ macroBusy: null, hardenJob: null });
  }
}

/** Stops the running harden (its child process is killed); the reply then says it was cancelled. */
export async function cancelHarden(): Promise<void> {
  const job = useDigitalRun.getState().hardenJob;
  if (job) await (await backend()).cancel([job]);
}

/** Picks the folder of a macro hardened elsewhere, checks it against the package, copies it into macros/<cell>/ and records it. */
export async function importMacroFolder(): Promise<void> {
  const s = useApp.getState();
  if (!s.project || useDigitalRun.getState().macroBusy) return;
  if (!s.dir) return void useDigitalRun.setState({ macroProblem: NO_FOLDER });
  const b = await backend();
  const source = await b.pickFolder("Pick the folder of a macro hardened elsewhere (GDS, LEF, CDL, Liberty)", s.dir);
  if (!source) return;
  useDigitalRun.setState({ macroBusy: "import", macroProblem: null });
  try {
    const r = await b.importMacro({ dir: s.dir, source, pdkId: s.project.pdk.id });
    if (!r.ok) return void useDigitalRun.setState({ macroProblem: { error: r.error, fix: r.fix } });
    recordMacro(r.manifest, r.entry);
    actions.toast(`Imported ${r.manifest.cellName} into macros/${r.manifest.cellName}/${r.warnings.length ? ` with ${r.warnings.length} warning${r.warnings.length > 1 ? "s" : ""}, listed in the Macro tab` : ""}.`);
  } finally {
    useDigitalRun.setState({ macroBusy: null });
  }
}

/**
 * Signs a macro off on its own with the package's DRC and LVS decks, one job per deck in the Jobs
 * tab: its GDS exactly as saved in macros/<cell>/, LVS against the package's standard-cell netlist
 * and the macro's powered CDL (`macroSignoffJobInput`, as `latchworks signoff --macro` does). The
 * decks that ran are recorded in macros/<cell>/signoff.json (merged with the old record), which
 * the tapeout precheck reads.
 */
export async function signOffMacro(cellName: string): Promise<void> {
  const s = useApp.getState();
  const pdk = pdkOf(s.project, s.pdks);
  if (!pdk || useDigitalRun.getState().macroBusy) return;
  if (!s.dir) return void useDigitalRun.setState({ macroProblem: NO_FOLDER });
  // Busy from the click on, so a second click while the macro is read does not start another run.
  useDigitalRun.setState({ macroBusy: "signoff", macroProblem: null });
  const stop = (error: string, fix: string) => void useDigitalRun.setState({ macroBusy: null, macroProblem: { error, fix } });
  let b: Awaited<ReturnType<typeof backend>>;
  let prepared: { input: SignoffInput; schematicNetlist: string; checks: SignoffCheck[]; hash: string; old: MacroSignoffRecord | null };
  try {
    b = await backend();
    const info = (await b.listMacros(s.dir)).find((m) => m.cellName === cellName);
    if (!info?.manifest) return stop(`macros/${cellName}/ is missing.`, "Harden or import it.");
    if (!info.hashOk) return stop(`macros/${cellName}/ was edited by hand.`, "Harden or import it again.");
    if (info.manifest.pdkId !== pdk.id) return stop(`${cellName} is for ${info.manifest.pdkId}, not ${pdk.manifest.name}.`, "Harden it again for this PDK.");
    const views = await b.readMacro(s.dir, cellName, { includeGds: true });
    if (!views?.gdsBase64 || views.views.cdl == null) return stop(`macros/${cellName}/ has no GDS or CDL.`, "Harden or import it again.");
    const cfg = pdk.layout?.stdCells;
    const lib = cfg ? await b.readPdkCellFile(pdk.id, cfg.cdl).catch(() => null) : null;
    const { input, schematicNetlist } = macroSignoffJobInput(pdk, cellName, base64Bytes(views.gdsBase64), views.views.cdl, lib);
    prepared = { input, schematicNetlist, checks: macroSignoffChecks(pdk), hash: info.manifest.contentHash, old: info.signoff ?? null };
  } catch (e) {
    return stop((e as Error).message, "");
  }
  const lvs = macroLvsChecks(pdk);
  const runs = prepared.checks.map((check) => ({ check, title: signoffChecks(pdk).find((c) => c.check === check)?.title ?? check, name: hardenJobName().replace("harden", "signoff") }));
  const jobIds = queueJobs(runs.map((r) => ({ kind: "signoff" as const, label: `${r.title} ${cellName} (macro)`, cellId: s.cellId, cancel: () => void b.cancel([r.name]) })));
  useDigitalRun.setState({ signoffRun: { cellName, jobs: jobIds } });
  const reports: SignoffReport[] = [];
  try {
    // Once a deck is cancelled the run stops: the decks after it are cancelled without starting.
    let stopped = false;
    for (const [i, r] of runs.entries()) {
      const jobId = jobIds[i];
      if (wasCancelled(jobId)) continue;
      if (stopped) {
        finishJob(jobId, "cancelled", { message: "Cancelled before it ran." });
        continue;
      }
      patchJob(jobId, { status: "running" });
      try {
        const job = { ...buildSignoffJob(r.check, { ...prepared.input, ...(lvs.has(r.check) ? { schematicNetlist: prepared.schematicNetlist } : {}) }), job: r.name };
        const report = readSignoffRun(job, await b.runSignoff(job));
        reports.push(report);
        finishJob(jobId, report.status === "cancelled" ? "cancelled" : report.status === "ran" ? "done" : "failed", { log: report.log, message: report.fix ? `${report.summary} ${report.fix}` : report.summary });
        if (report.status === "cancelled") stopped = true;
      } catch (e) {
        finishJob(jobId, "failed", { message: (e as Error).message });
      }
    }
    const record = macroSignoffRecordOf(prepared.hash, pdk.id, reports);
    if (record) await b.writeMacroSignoff(s.dir, cellName, mergeMacroSignoff(prepared.old, record));
    relist();
    const st = record ? macroSignoffStatus(cellName, prepared.hash, mergeMacroSignoff(prepared.old, record), prepared.checks) : null;
    actions.toast(st ? (st.fix ? `${st.message} ${st.fix}` : st.message) : `No deck ran on ${cellName}. See the Jobs tab.`);
  } catch (e) {
    stop(`Could not save ${cellName}'s sign-off: ${(e as Error).message}`, "Sign it off again.");
  } finally {
    useDigitalRun.setState({ macroBusy: null, signoffRun: null });
  }
}

/** Stops the macro sign-off in flight: the deck running is killed, the ones waiting are cancelled without starting. */
export function cancelMacroSignoff(): void {
  const run = useDigitalRun.getState().signoffRun;
  if (run) for (const id of run.jobs) cancelJob(id);
}

/** Records a macro found in the folder (hardened by the CLI or an agent) in the project, with its abstract from its LEF. */
async function addLocalToProject(cellName: string) {
  const s = useApp.getState();
  if (!s.dir) return;
  try {
    const views = await (await backend()).readMacro(s.dir, cellName);
    if (!views) return void useDigitalRun.setState({ macroProblem: { error: `macros/${cellName}/ has no macro.json any more.`, fix: "Import or harden the macro again." } });
    recordMacro(views.manifest, projectMacroEntry(views.manifest, views.views.lef ?? null));
  } catch (e) {
    useDigitalRun.setState({ macroProblem: { error: `Could not read macros/${cellName}/: ${(e as Error).message}`, fix: "Import or harden the macro again." } });
  }
}

/** The Yosys row of the add-ons report: the one a harden would run (LATCHWORKS_YOSYS, the add-on, the bundled copy, PATH). */
function useYosysAddon(): AddonStatus | null | undefined {
  const rev = useAddonsRevision();
  const [status, setStatus] = useState<AddonStatus | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    void backend()
      .then((b) => b.addonsStatus())
      .then((r) => live && setStatus(r.addons.find((a) => a.id === "yosys") ?? null))
      .catch(() => live && setStatus(null));
    return () => {
      live = false;
    };
  }, [rev]);
  return status;
}

/** The project's macros and this computer's folders side by side, each with its sync state. */
export function useMacroSyncRows(pdkId: string | undefined): MacroSyncRow[] {
  const records = useApp((s) => s.project?.macros);
  const local = useDigitalRun((s) => s.localMacros);
  const yosys = useYosysAddon();
  return useMemo(() => {
    const list = local ?? [];
    // The WebAssembly Yosys in use (the add-on, else the bundled copy): its content hash, the same for both copies of one release.
    const yosysSha = yosys && (yosys.source === "addon" || yosys.source === "bundled") ? (yosys.contentSha256 ?? null) : null;
    const localToolchain = pdkId ? inferLocalToolchain(list, { pdkId, appVersion: __APP_VERSION__, yosysAddonSha256: yosysSha }) : null;
    return macroSyncRows(records, list, { localToolchain });
  }, [records, local, yosys, pdkId]);
}

function SyncBadge({ row }: { row: MacroSyncRow }) {
  const b = MACRO_SYNC_BADGE[row.status.state];
  return (
    <span className={`to-st ${b.tone}`} data-macro-sync={row.status.state} title={row.status.fix ? `${row.status.message} ${row.status.fix}` : row.status.message}>
      {b.label}
    </span>
  );
}

/** Where this computer's copy of a macro stands on its own sign-off with the package's decks (`signoff.json`). */
function SignoffBadge({ local, pdk }: { local: LocalMacroInfo | null | undefined; pdk: Pdk | null }) {
  const st = pdk ? localMacroSignoff(local, pdk) : null;
  if (!st) return <span className="si-dim">–</span>;
  const b = MACRO_SIGNOFF_BADGE[st.state];
  return (
    <span className={`to-st ${b.tone}`} data-macro-signoff={st.state} title={st.fix ? `${st.message} ${st.fix}` : st.message}>
      {b.label}
    </span>
  );
}

/** Opens a macro in the Macro tab and, when this computer has its files, its GDS in the Layout panel. */
export const openMacro = (row: MacroSyncRow) => {
  const manifest = row.shared?.manifest ?? row.local?.manifest;
  if (!manifest) return;
  useDigitalRun.setState({ macro: manifest, macroAutoLoaded: true });
  reveal("macro");
  // Only a copy on this computer has a GDS to show.
  if (row.local?.manifest && row.local.filesPresent) void loadMacroLayout(row.cellName);
};

/** The Files panel's Macros: the project's and this folder's macros with their sync pill; a click opens one. */
export function MacroList({ pdkId, filter = "", exclude = [] }: { pdkId: string | undefined; filter?: string; exclude?: string[] }) {
  const rows = useMacroSyncRows(pdkId).filter((r) => !exclude.includes(r.cellName));
  const dir = useApp((s) => s.dir);
  const open = useDigitalRun((s) => s.macro?.cellName ?? null);
  const needle = filter.trim().toLowerCase();
  const shown = needle ? rows.filter((r) => r.cellName.toLowerCase().includes(needle) || MACRO_SYNC_BADGE[r.status.state].label.toLowerCase().includes(needle)) : rows;
  return (
    <div data-digital="macro-list" role="list" aria-label="Macros">
      {!shown.length && <TreeNote>{needle ? "No matching macros" : dir ? "No macros yet" : "Save project to keep macros"}</TreeNote>}
      {shown.map((row) => (
        <TreeRow
          key={row.cellName}
          icon="chip"
          name={row.cellName}
          tag={<SyncBadge row={row} />}
          selected={open === row.cellName}
          strong={open === row.cellName}
          disabled={!row.shared && !row.local?.manifest}
          title={`Open ${row.cellName}: its layout on the right, its manifest in the Macro tab`}
          main={{ role: "listitem", "data-macro-item": row.cellName }}
          onClick={() => openMacro(row)}
        />
      ))}
    </div>
  );
}

/**
 * When the Digital workspace opens on a project with a ready macro (on this computer, with the
 * project's hash), shows its foundry layout on the canvas at once, once per project.
 */
export function useAutoLoadMacroLayout(pdkId: string | undefined): void {
  const rows = useMacroSyncRows(pdkId);
  const tried = useDigitalRun((s) => s.macroAutoLoaded);
  const loaded = useDigitalRun((s) => s.macroLayoutCell ?? s.macroLayoutLoading);
  useEffect(() => {
    if (tried || loaded) return;
    const ready = rows.find((r) => r.status.state === "ready" && r.local?.manifest && r.local.filesPresent && r.local.hashOk);
    if (!ready) return;
    useDigitalRun.setState({ macroAutoLoaded: true, macro: useDigitalRun.getState().macro ?? ready.local!.manifest });
    void loadMacroLayout(ready.cellName);
  }, [rows, tried, loaded]);
}

/**
 * The Foundry tab: what the PDK and this computer need before Verilog can be hardened onto foundry
 * cells (left column) beside the project's macros (right), with the actions in one footer row.
 * `primary` makes Harden the view's one primary button (it is not while the Layout panel shows its own).
 */
export function FoundryPane({ pdk, onHarden, onImport, primary = true }: { pdk: Pdk; onHarden: () => void; onImport: () => void; primary?: boolean }) {
  const cfg = pdk.layout?.stdCells;
  const yosys = useYosysAddon();
  const dir = useApp((s) => s.dir);
  const busy = useDigitalRun((s) => s.macroBusy);
  const problem = useDigitalRun((s) => s.macroProblem);
  const rows = useMacroSyncRows(pdk.id);
  const yv = yosysStatusView(yosys);
  const noFolder = dir ? undefined : "Save the project in a folder first: macros go to its macros/<cell>/";
  return (
    <>
      <div className="dg-cols dg-cols-2" data-digital="foundry">
        <section className="dg-col" aria-label="Foundry mode">
          <div className="si-sec-h"><span>Foundry mode</span></div>
          <div className="si-kv">
            <span>Standard cells</span>
            {cfg ? (
              <span className="to-st good" title={`${cfg.libraryName}: ${cfg.qualifiedCells.length} cells qualified in row context with the foundry decks`}>{cfg.libraryName}</span>
            ) : (
              <span className="to-st warn" title={`${pdk.manifest.name} declares no layout.stdCells in its package`}>Not configured</span>
            )}
          </div>
          {cfg && (
            <div className="si-kv">
              <span>Qualified cells</span>
              <span className="si-res">{cfg.qualifiedCells.length}</span>
            </div>
          )}
          <div className="si-kv">
            <span>Yosys</span>
            {yv.tone ? (
              <span className={`to-st ${yv.tone}`} title={yv.title} data-digital="yosys">{yv.label}</span>
            ) : (
              <span className="si-res" data-digital="yosys">{yv.label}</span>
            )}
          </div>
          <div className="si-kv">
            <span>Instant preview</span>
            <span className="to-st" title="The preview maps the RTL onto generic Latchworks cells: area, timing and power are estimates, and the tapeout precheck fails its abstract geometry on purpose.">Estimate only</span>
          </div>
          {!cfg && (
            <div className="note warn" role="status">
              <Icon name="help" size={14} />
              <span className="note-text">{pdk.manifest.name} has no foundry standard-cell library set up yet, so Verilog cannot be hardened onto it. Import a macro hardened elsewhere instead.</span>
            </div>
          )}
          {cfg && yv.missing && (
            <div className="note bad" role="status" data-digital="yosys-missing">
              <Icon name="help" size={14} />
              <span className="note-text">{yv.missing.error} {yv.missing.fix}</span>
              <button className="ghost small" onClick={() => useApp.setState({ modal: "addons" })}>Add-ons…</button>
            </div>
          )}
          {problem && (
            <div className="note bad" role="alert" data-digital="macro-problem">
              <Icon name="help" size={14} />
              <span className="note-text">{problem.error} {problem.fix}</span>
              <button className="icon small" title="Dismiss" aria-label="Dismiss" onClick={() => useDigitalRun.setState({ macroProblem: null })}>
                <Icon name="close" size={12} />
              </button>
            </div>
          )}
        </section>
        <section className="dg-col" aria-label="Macros">
          <div className="si-sec-h">
            <span>Macros</span>
            {rows.length > 0 && <span className="si-n">{rows.length}</span>}
          </div>
          {rows.length === 0 ? (
            <div className="si-none">
              <Icon name="chip" size={14} />
              <span>{dir ? "No macros yet. Harden the RTL or import a macro hardened elsewhere." : "Save the project in a folder to keep macros in its macros/."}</span>
            </div>
          ) : (
            <table className="si-table static dg-macro-table" data-digital="macros">
              <thead><tr><th>Macro</th><th>Origin</th><th>This computer</th><th>Sign-off</th><th /></tr></thead>
              <tbody>
                {rows.map((row) => {
                  const m = row.shared?.manifest ?? row.local?.manifest;
                  return (
                    <tr key={row.cellName} data-macro={row.cellName}>
                      <td>
                        <button className="link dg-macro-open" onClick={() => openMacro(row)} title={`Open ${row.cellName}: its layout on the right, its manifest in the Macro tab`} disabled={!m}>
                          {row.cellName}
                        </button>
                      </td>
                      <td className="si-dim">{m ? (m.origin === "hardened" ? "Hardened" : "Imported") : "–"}</td>
                      <td><SyncBadge row={row} /></td>
                      <td><SignoffBadge local={row.local} pdk={pdk} /></td>
                      <td className="dg-cell-end">
                        {!row.inProject && row.local?.manifest && (
                          <button className="ghost small" data-digital="add-macro" title={`Record ${row.cellName}'s manifest in the project, so a live session shares it`} onClick={() => void addLocalToProject(row.cellName)}>
                            Add to project
                          </button>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </section>
      </div>
      <div className="si-foot">
        <button className="ghost small" data-digital="inspect-macro" title="Open a macro.json from anywhere and inspect it" onClick={() => void pickMacroManifest()}>Inspect…</button>
        <span className="spacer" />
        <button className="ghost small" data-digital="import-macro" disabled={!!busy || !dir} title={noFolder ?? "Import a macro hardened elsewhere: check it against the PDK and copy it into macros/<cell>/"} onClick={onImport}>
          {busy === "import" ? "Importing…" : "Import…"}
        </button>
        {busy === "harden" ? (
          <>
            <span className="si-res" role="status" data-digital="hardening">Hardening…</span>
            <button className="ghost small" data-digital="cancel-harden" title="Stop hardening; nothing is written to macros/" onClick={() => void cancelHarden()}>
              Cancel
            </button>
          </>
        ) : (
          <button className={cfg && primary ? "primary small" : "ghost small"} data-digital="harden" disabled={!!busy || !dir || !cfg || !!yv.missing} title={noFolder ?? (!cfg ? `${pdk.manifest.name} has no standard-cell library to harden onto` : yv.missing ? "Yosys is missing: see the note in the Foundry tab" : "Synthesize, place and route the RTL files on the PDK's own standard cells into macros/<top>/")} onClick={onHarden}>
            Harden
          </button>
        )}
      </div>
    </>
  );
}

const status = (s: "unchecked" | "clean" | "failed") => (s === "clean" ? <span className="to-st good">Clean</span> : s === "failed" ? <span className="to-st bad">Failed</span> : <span className="to-st">Not run</span>);
const ns = (v: number | null) => (v === null ? "–" : `${v.toFixed(3)} ns`);

/** Where the macro stands on this computer against the project's (and a live session's) record, with the fix. */
function MacroSyncSection({ macro }: { macro: MacroManifest }) {
  const rows = useMacroSyncRows(useApp((s) => s.project?.pdk.id));
  const row = rows.find((r) => r.cellName === macro.cellName);
  if (!row) return null;
  const { status } = row;
  const shareLocal = row.inProject && row.local?.manifest && row.local.hashOk && (status.state === "hash_mismatch" || status.state === "toolchain_mismatch");
  return (
    <>
      <div className="si-kv">
        <span>This computer</span>
        <SyncBadge row={row} />
      </div>
      <div className="si-kv">
        <span>In the project</span>
        <span className="si-res">{row.inProject ? "Recorded" : "Not recorded"}</span>
      </div>
      {status.state !== "ready" && (
        <div className={`note ${MACRO_SYNC_BADGE[status.state].tone}`} role="status" data-digital="macro-sync-note">
          <Icon name="help" size={14} />
          <span className="note-text">{status.message} {status.fix}</span>
          {shareLocal && (
            <button className="ghost small" title="Replace the project's record with this computer's intact copy, so peers fetch it" onClick={() => void addLocalToProject(macro.cellName)}>
              Use this copy
            </button>
          )}
        </div>
      )}
      {!row.inProject && row.local?.manifest && (
        <div className="note" role="status">
          <Icon name="help" size={14} />
          <span className="note-text">macros/{macro.cellName}/ is on this computer but not recorded in the project, so a live session does not share it.</span>
          <button className="ghost small" onClick={() => void addLocalToProject(macro.cellName)}>Add to project</button>
        </div>
      )}
    </>
  );
}

/** The macro's own sign-off with the package's foundry decks, as recorded beside it. */
function MacroDecksRow({ macro }: { macro: MacroManifest }) {
  const local = useDigitalRun((s) => s.localMacros?.find((m) => m.cellName === macro.cellName) ?? null);
  const pdk = useApp((s) => pdkOf(s.project, s.pdks));
  return (
    <div className="si-kv" data-digital="macro-decks">
      <span>Foundry decks</span>
      <SignoffBadge local={local} pdk={pdk} />
    </div>
  );
}

/** Signs the macro off with the package's DRC and LVS decks (a job per deck), or stops the run. */
function SignOffButton({ macro }: { macro: MacroManifest }) {
  const busy = useDigitalRun((s) => s.macroBusy);
  const run = useDigitalRun((s) => s.signoffRun);
  const local = useDigitalRun((s) => s.localMacros?.find((m) => m.cellName === macro.cellName) ?? null);
  const pdk = useApp((s) => pdkOf(s.project, s.pdks));
  if (run?.cellName === macro.cellName)
    return (
      <>
        <span className="si-res" role="status" data-digital="signing-off">Signing off…</span>
        <button className="ghost small" data-digital="cancel-signoff" title="Stop the deck running; the ones waiting are not started" onClick={() => cancelMacroSignoff()}>Cancel</button>
      </>
    );
  const st = pdk ? localMacroSignoff(local, pdk) : null;
  const why = !local?.manifest ? `macros/${macro.cellName}/ is not on this computer: fetch or import it first` : !local.hashOk ? `macros/${macro.cellName}/ does not match its macro.json: harden or import it again` : !st ? "The package declares no DRC or LVS deck" : null;
  return (
    <button className={st && st.state !== "signed-off" ? "primary small" : "ghost small"} data-digital="signoff-macro" disabled={!!busy || !!why} title={why ?? `Run the package's DRC and LVS decks on ${macro.cellName}'s GDS as saved, and record the result beside it for the tapeout precheck`} onClick={() => void signOffMacro(macro.cellName)}>
      {st?.state === "signed-off" ? "Sign off again" : "Sign off"}
    </button>
  );
}

/** Opens the target cell's layout and places the macro there, generates the layout (which places it), or shows the placement. */
function placeMacroIn(t: MacroPlaceTarget, cellName: string) {
  actions.openCell(t.cellId);
  actions.setWorkspace("layout");
  if (t.action === "place") layoutActions.placeMacro(cellName);
  else if (t.action === "generate") layoutActions.generateFromSchematic();
  else {
    const ref = useLayout.getState().layouts[t.cellId]?.refs?.find((r) => r.cell.toLowerCase() === cellName.toLowerCase());
    useLayout.setState((s) => ({ selectedRef: ref?.id ?? null, selected: [], selectedInstance: null, zoomRequest: { n: s.zoomRequest.n + 1 } }));
  }
}

const PLACE_WORD: Record<MacroPlaceTarget["action"], string> = { place: "Place in", generate: "Generate", show: "Show in" };

/** Places the macro in the layout of the cell that uses it (a menu when several do). */
function PlaceInLayoutButton({ macro }: { macro: MacroManifest }) {
  const project = useApp((s) => s.project);
  const cellId = useApp((s) => s.cellId);
  const layouts = useLayout((s) => s.layouts);
  const busy = useDigitalRun((s) => !!s.macroBusy);
  const { targets, problem } = useMemo(() => macroPlaceTargets(project, macro.cellName, cellId, (id) => layouts[id]), [project, macro.cellName, cellId, layouts]);
  if (targets.length > 1)
    return (
      <Dropdown className="ghost small" title={`Place ${macro.cellName} in a layout`} align="right" disabled={busy} button={<>Place in layout <Icon name="down" size={12} /></>}>
        {(close) => targets.map((t) => <button key={t.cellId} role="menuitem" data-place-target={t.cellId} onClick={() => (close(), placeMacroIn(t, macro.cellName))}>{PLACE_WORD[t.action]} {t.cellName}</button>)}
      </Dropdown>
    );
  const t = targets[0];
  const label = t?.action === "generate" ? "Generate layout" : t?.action === "show" ? "Show in layout" : "Place in layout";
  const title = problem ?? (t.action === "generate" ? `Generate ${t.cellName}'s layout, with ${macro.cellName} placed` : t.action === "show" ? `Show ${macro.cellName} in ${t.cellName}'s layout` : `Place ${macro.cellName} in ${t.cellName}'s layout`);
  return (
    <button className="ghost small" data-digital="place-macro" disabled={busy || !t} title={title} onClick={() => t && placeMacroIn(t, macro.cellName)}>
      {label}
    </button>
  );
}

/** Whether the macro's foundry GDS is on the canvas, with a way to show it, or why it could not be read. */
function MacroLayoutSection({ macro }: { macro: MacroManifest }) {
  const shown = useDigitalRun((s) => s.macroLayout !== null && s.macroLayoutCell === macro.cellName);
  const loading = useDigitalRun((s) => s.macroLayoutLoading === macro.cellName);
  const problem = useDigitalRun((s) => (s.macroLayoutProblem?.cellName === macro.cellName ? s.macroLayoutProblem.error : null));
  const local = useDigitalRun((s) => s.localMacros?.find((m) => m.cellName === macro.cellName) ?? null);
  const onCanvas = useDigitalRun((s) => s.canvasView === "foundry");
  return (
    <>
      <div className="si-kv">
        <span>Layout</span>
        {shown && onCanvas ? (
          <span className="to-st good" data-digital="macro-layout-shown">Shown</span>
        ) : shown ? (
          <button className="ghost small" data-digital="show-macro-layout" title="Show the foundry GDS in the Layout panel instead of the Instant Preview" onClick={() => (useDigitalRun.setState({ canvasView: "foundry" }), useDigitalFlow.getState().setRightOpen?.(true))}>Show layout</button>
        ) : loading ? (
          <span className="si-res" role="status">Loading…</span>
        ) : (
          <button className="ghost small" data-digital="load-macro-layout" disabled={!local?.filesPresent} title={local?.filesPresent ? `Read macros/${macro.cellName}/${macro.cellName}.gds into the Layout panel` : `macros/${macro.cellName}/ is not on this computer: fetch or import it first`} onClick={() => void loadMacroLayout(macro.cellName)}>
            Show layout
          </button>
        )}
      </div>
      {problem && (
        <div className="note bad" role="alert" data-digital="macro-layout-problem">
          <Icon name="help" size={14} />
          <span className="note-text">{problem}</span>
        </div>
      )}
    </>
  );
}

/** The Macro tab: a read-only view of a macro's manifest, in three columns (overview, sign-off and timing, identity). */
export function MacroInspector({ macro }: { macro: MacroManifest }) {
  const [w, h] = [macro.bboxUm[2] - macro.bboxUm[0], macro.bboxUm[3] - macro.bboxUm[1]];
  const counts = Object.entries(macro.cellCounts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const total = counts.reduce((a, [, n]) => a + n, 0);
  const unq = new Set(macro.unqualifiedCells);
  const signals = macro.ports.filter((p) => p.use !== "POWER" && p.use !== "GROUND");
  const t = macro.toolchain;
  return (
    <>
      <div className="dg-cols dg-cols-3" data-digital="macro">
        <section className="dg-col" aria-label="Overview">
          <div className="si-target" title={`${macro.cellName} on ${macro.pdkId}`}>
            <Icon name="chip" size={14} />
            <b>{macro.cellName}</b>
            <span className="tag">{macro.pdkId}</span>
          </div>
          <div className="si-kpis">
            <div className="si-kpi">
              <span className="si-kpi-label">Size</span>
              <span className="si-kpi-val">{w} × {h} µm</span>
            </div>
            <div className="si-kpi">
              <span className="si-kpi-label">Cells</span>
              <span className="si-kpi-val">{total}</span>
              <span className="si-kpi-sub">{counts.length} types</span>
            </div>
            <div className="si-kpi">
              <span className="si-kpi-label">Pins</span>
              <span className="si-kpi-val">{signals.length}</span>
              <span className="si-kpi-sub">{macro.powerNet} / {macro.groundNet}</span>
            </div>
            <div className={`si-kpi${unq.size ? " bad" : ""}`} title={unq.size ? "LVS runs without per-cell foundry-finding records for these cells" : "Every cell is qualified by the package"}>
              <span className="si-kpi-label">Unqualified</span>
              <span className="si-kpi-val">{unq.size}</span>
            </div>
          </div>
          <MacroLayoutSection macro={macro} />
          <MacroSyncSection macro={macro} />
        </section>
        <section className="dg-col" aria-label="Sign-off and timing">
          <div className="si-sec-h"><span>Sign-off</span></div>
          <div className="si-kv"><span>DRC</span>{status(macro.signoff.drc)}</div>
          <div className="si-kv"><span>LVS</span>{status(macro.signoff.lvs)}</div>
          <MacroDecksRow macro={macro} />
          <div className="si-kv">
            <span>Equivalence</span>
            {macro.equivalence === "yosys" ? <span className="to-st good" title="Yosys proved the routed netlist equal to the RTL">Proven</span> : macro.equivalence === "structural" ? <span className="to-st good" title="The routed netlist matches the synthesised one cell for cell">Structural</span> : <span className="to-st">Not checked</span>}
          </div>
          {macro.timing?.length ? (
            <>
              <div className="si-sec-h"><span>Worst slack</span></div>
              <table className="si-table static">
                <thead><tr><th>Corner</th><th className="num">Setup</th><th className="num">Hold</th></tr></thead>
                <tbody>
                  {macro.timing.map((c) => (
                    <tr key={c.corner}>
                      <td>{c.corner.toUpperCase()}</td>
                      <td className={`num${c.setupWnsNs !== null && c.setupWnsNs < 0 ? " si-res bad" : ""}`}>{ns(c.setupWnsNs)}</td>
                      <td className={`num${c.holdWnsNs !== null && c.holdWnsNs < 0 ? " si-res bad" : ""}`}>{ns(c.holdWnsNs)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          ) : null}
          {macro.warnings.map((m, i) => (
            <div key={i} className="note warn">
              <Icon name="help" size={14} />
              <span className="note-text">{m}</span>
            </div>
          ))}
        </section>
        <section className="dg-col" aria-label="Identity">
          <div className="si-sec-h"><span>Identity</span></div>
          <div className="si-kv"><span>Content hash</span><code className="si-hash" title={macro.contentHash}>{macro.contentHash.slice(0, 16)}…</code></div>
          <div className="si-kv"><span>Cell library</span><code className="si-hash" title={t.cellLibraryHash ?? undefined}>{t.cellLibraryHash ? `${t.cellLibraryHash.slice(0, 12)}…` : "–"}</code></div>
          <div className="si-kv"><span>Pin access</span><code className="si-hash" title={t.pinAccessTableHash ?? undefined}>{t.pinAccessTableHash ? `${t.pinAccessTableHash.slice(0, 12)}…` : "–"}</code></div>
          <div className="si-kv"><span>Yosys</span><code className="si-hash" title={t.yosysAddonSha256 ?? undefined}>{t.yosysAddonSha256 ? (t.yosysAddonSha256.startsWith("native:") ? t.yosysAddonSha256 : `${t.yosysAddonSha256.slice(0, 12)}…`) : "–"}</code></div>
          <div className="si-kv"><span>Origin</span><span className="si-res">{macro.origin === "hardened" ? "Hardened" : "Imported"}</span></div>
          <div className="si-kv"><span>Made with</span><span className="si-res">{t.appVersion}</span></div>
          <div className="si-kv">
            <span>Live session</span>
            <span className="si-res" title="A live session carries a placed macro's manifest (hash, ports, size, status), never its files: peers fetch macros/<cell>/ by hash, and foundry sign-off waits until their copy has this hash.">Manifest only</span>
          </div>
          <div className="si-kv">
            <span>Behavioural model</span>
            <span className="si-res">{macro.behavioralVerilogFile ?? "–"}</span>
          </div>
          <div className="si-discs">
            <details>
              <summary>
                <Icon name="right" size={11} />
                <b>Standard cells</b>
                <span className="si-res">{counts.length}</span>
              </summary>
              <div className="si-disc-body">
                <table className="si-table static">
                  <thead><tr><th>Cell</th><th className="num">Count</th></tr></thead>
                  <tbody>
                    {counts.map(([c, n]) => (
                      <tr key={c}>
                        <td>{c}{unq.has(c) && <> <span className="tag warn" title="Not qualified by the package">Unqualified</span></>}</td>
                        <td className="num">{n}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
            <details>
              <summary>
                <Icon name="right" size={11} />
                <b>Pins</b>
                <span className="si-res">{macro.ports.length}</span>
              </summary>
              <div className="si-disc-body">
                <table className="si-table static">
                  <thead><tr><th>Pin</th><th>Use</th><th className="num" title="Antenna gate area, µm²">Gate µm²</th></tr></thead>
                  <tbody>
                    {macro.ports.map((p) => (
                      <tr key={p.name}>
                        <td>{p.name}</td>
                        <td className="si-dim">{p.direction.toLowerCase()} {p.use.toLowerCase()}</td>
                        <td className="num">{p.antennaGateArea ?? "–"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          </div>
        </section>
      </div>
      <div className="si-foot">
        <button className="ghost small" onClick={() => useDigitalRun.setState({ macro: null, dockTab: "foundry" })}>Close macro</button>
        <span className="spacer" />
        <button className="ghost small" onClick={() => void pickMacroManifest()}>Inspect macro.json…</button>
        <PlaceInLayoutButton macro={macro} />
        <SignOffButton macro={macro} />
      </div>
    </>
  );
}
