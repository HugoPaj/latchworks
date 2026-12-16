// Digital RTL-to-GDS workspace, laid out like the schematic's: the project's RTL files and macros
// on the left (Ctrl+B), the open file in a wide code editor in the middle with the results dock
// under it (Ctrl+J: Summary, Precheck, Foundry, Macro), and the silicon on the right (Ctrl+Shift+B):
// the hardened macro's foundry GDS (Foundry) or the Instant Preview (synthesis, placement and
// routing onto Latchworks' generic cells: an estimate, never foundry silicon), with a toggle when
// both exist. The RTL is `Project.digital.files` (model/digital-files.ts), saved as <project>/rtl/.
// Harden takes every Verilog file, the .sdc constraints and the top module; the Instant Preview
// maps one module (the open file, or the top's).

import { Fragment, useEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { SHUTTLE_TEMPLATES, STD_CELLS, shuttleOffered, type PrecheckResult } from "../../../core/digital-flow.ts";
import type { Pdk } from "../../../core/pdk.ts";
import { cancelDigitalFlow, isCancelled, runDigitalFlowJob } from "../model/digital-worker.ts";
import { backend } from "../bridge.ts";
import { actions, pdkOf, useApp } from "../store.ts";
import { LayoutCanvas } from "./LayoutCanvas.tsx";
import { useDigitalFlow, useDigitalRun, type DigitalDockTab, type DigitalRunState } from "../ui/digital-bridge.ts";
import type { DigitalSettings } from "../../../core/model/types.ts";
import "../ui/silicon.css";
import { Icon, type IconName } from "../ui/Icon.tsx";
import { Tooltip } from "../ui/Tooltip.tsx";
import { DockLayout, DockMaxButton, useDockPanelDrag, type DockPanelDefs } from "../ui/dock/DockLayout.tsx";
import { dockActions, useDock } from "../ui/dock/dock-store.ts";
import { PanelBoundary } from "../ui/ErrorBoundary.tsx";
import { VerilogEditor } from "../ui/VerilogEditor.tsx";
import { extractVerilogErrorLine } from "../model/verilog-highlight.ts";
import {
  buildDesignHierarchy,
  hardenSources,
  isRtlSource,
  isSafeRtlFileName,
  MAX_RTL_FILE_BYTES,
  newRtlFileText,
  normalizeDigitalFiles,
  previewSource,
  RTL_KIND_LABEL,
  rtlFileKind,
  rtlFileNameProblem,
  uniqueRtlFileName,
  withDigitalFiles,
  type DesignHierarchyNode,
  type DigitalFiles,
} from "../model/digital-files.ts";
import { MACRO_SYNC_BADGE } from "../model/macros.ts";
import { librelaneExport } from "../model/librelane-export.ts";
import { ContextMenu, menuPointFor } from "../ui/ContextMenu.tsx";
import { TreeAction, TreeBranch, TreeConfirm, TreeFilter, TreeNote, TreeRow, TreeSection } from "../ui/Tree.tsx";
import { cancelHarden, FoundryPane, hardenMacro, importMacroFolder, MacroInspector, MacroList, openMacro, pickMacroManifest, useAutoLoadMacroLayout, useLocalMacros, useMacroSyncRows } from "./DigitalFoundry.tsx";

const PREVIEW_TITLE = "Instant Preview maps the RTL onto Latchworks' generic cells, not the foundry's: area, timing and power are estimates and the layout is not foundry silicon (the tapeout precheck fails it on purpose). See the Foundry tab to harden onto the PDK's own standard cells.";

const STATUS_ICON: Record<string, string> = { pass: "✓", fail: "✗", warn: "!", skip: "–" };

/** The icon and short detail a file kind carries in the Browser-style Files tree. */
const KIND_ICON: Record<string, IconName> = { verilog: "verilog", systemverilog: "verilog", header: "netlist", sdc: "setup" };
const KIND_DETAIL: Record<string, string> = { verilog: "Verilog", systemverilog: "SV", header: "Header", sdc: "SDC" };

const flow = () => useDigitalFlow.getState();

/** Header of the RTL editor card: draggable into any dock slot, with Full screen and Pop out when alone. */
function DigitalEditorHead({ file, kindLabel }: { file: string; kindLabel: string }) {
  const dock = useDockPanelDrag("digital-editor");
  const alone = !!dock?.alone;
  return (
    <div
      className={`card-head dg-code-head${alone ? " draggable" : ""}`}
      title={alone ? "Drag to move RTL editor, or past the window edge to pop out" : undefined}
      data-dock-drag={alone ? "digital-editor" : undefined}
      onPointerDown={alone ? dock.onPointerDown : undefined}
      onDoubleClick={alone ? (e) => !(e.target as HTMLElement).closest("button") && dockActions.toggleMax("digital", "digital-editor") : undefined}
    >
      <b className="dg-file-title" title={`rtl/${file}`}>{file}</b>
      <span className="tag" data-digital="file-kind">{kindLabel}</span>
      {alone && (
        <>
          <span className="spacer" />
          <span className="dock-head-end">
            <DockMaxButton ws="digital" id="digital-editor" label="RTL editor" side="bottom" />
            <Tooltip title="Pop out RTL editor" hint="Show the RTL editor in a separate window (for a second monitor)" side="bottom">
              <button className="icon small dock-pop" aria-label="Pop out RTL editor" data-popout="digital-editor" onClick={dock.popOut}>
                <Icon name="popout" size={13} />
              </button>
            </Tooltip>
          </span>
        </>
      )}
    </div>
  );
}

export function DigitalWorkspace(_props: { onBack?: () => void }) {
  const project = useApp((s) => s.project);
  const pdks = useApp((s) => s.pdks);
  const pdk = pdkOf(project, pdks);
  // The RTL files, shuttle and clock are the project's (project.json and rtl/); the last run is
  // kept in ui/digital-bridge.ts, so both survive switching workspaces.
  const digital = project?.digital;
  const setDigital = (patch: DigitalSettings, merge = "digital-rtl") => actions.editProject((p) => ({ ...p, digital: { ...p.digital, ...patch } }), merge);
  const templateId = SHUTTLE_TEMPLATES.some((t) => t.id === digital?.templateId) ? digital!.templateId! : SHUTTLE_TEMPLATES[0].id;
  const template = SHUTTLE_TEMPLATES.find((t) => t.id === templateId)!;
  const rtl = useMemo(() => normalizeDigitalFiles(digital, template.exampleVerilog), [digital, template.exampleVerilog]);
  const clockMHz = digital?.clockMHz ?? 50;
  const setClockMHz = (v: number) => setDigital({ clockMHz: v });
  /** Writes the files (a legacy one-file source becomes files on its first edit). */
  const setFiles = (files: Record<string, string>, activeFile?: string, merge = "digital-rtl") =>
    actions.editProject((p) => ({ ...p, digital: withDigitalFiles(p.digital, files, activeFile) }), merge);
  const setFileText = (text: string) => setFiles({ ...rtl.files, [rtl.activeFile]: text }, rtl.activeFile);
  const openFile = (name: string) => name !== rtl.activeFile && setDigital({ activeFile: name }, "digital-active");

  const result = useDigitalRun((s) => s.result);
  const precheck = useDigitalRun((s) => s.precheck);
  const error = useDigitalRun((s) => s.error);
  const macroLayout = useDigitalRun((s) => s.macroLayout);
  const macroGds = useDigitalRun((s) => s.macroGds);
  const macroCell = useDigitalRun((s) => s.macroLayoutCell);
  const canvasView = useDigitalRun((s) => s.canvasView);
  const stdCells = pdk?.layout?.stdCells;
  // What the Layout panel shows: the foundry macro when asked for (or alone), else the preview.
  const view: "foundry" | "preview" | null = macroLayout && (canvasView === "foundry" || !result) ? "foundry" : result ? "preview" : null;
  const put = (patch: Partial<DigitalRunState>) => useDigitalRun.setState(patch);
  const [busy, setBusy] = useState(false);
  const leftOpen = useDigitalFlow((d) => d.leftOpen);
  const rightOpen = useDigitalFlow((d) => d.rightOpen);
  const bottomOpen = useDigitalFlow((d) => d.bottomOpen);
  const digitalMax = useDock((s) => s.max.digital);

  const offered = useMemo(() => (pdk ? Object.fromEntries(SHUTTLE_TEMPLATES.map((t) => [t.id, shuttleOffered(t, pdk)])) : {}), [pdk]);

  const pickTemplate = (id: string) => {
    const next = SHUTTLE_TEMPLATES.find((t) => t.id === id)!;
    // The example follows the shuttle until the RTL is edited.
    setDigital({ templateId: id, ...(rtl.legacy && digital?.source === template.exampleVerilog ? { source: next.exampleVerilog } : {}) });
    put({ precheck: null });
  };

  // The flow runs in a worker (model/digital-worker.ts); a new run cancels the one in flight.
  const run = () => {
    if (!pdk) return;
    setBusy(true);
    put({ error: null });
    flow().setRightOpen?.(true);
    const job = runDigitalFlowJob({ source: previewSource(rtl), pdk, templateId: template.id, clockHz: clockMHz * 1e6 });
    job.promise.then(
      ({ result, precheck }) => {
        // A new preview is what the user asked to see.
        put({ result, precheck, canvasView: "preview" });
        setBusy(false);
      },
      (e: unknown) => {
        // A cancelled run leaves the last result; a newer run owns the busy state.
        if (isCancelled(e)) return;
        put({ error: e instanceof Error ? e.message : String(e), result: null, precheck: null });
        setBusy(false);
      },
    );
  };
  const cancel = () => {
    cancelDigitalFlow();
    setBusy(false);
  };
  // Leaving the workspace (or the project closing) stops a run in flight.
  useEffect(() => () => cancelDigitalFlow(), []);

  const download = async () => {
    const s = useApp.getState();
    if (view === "foundry" && macroGds && macroCell) {
      if (await (await backend()).saveFile(`${macroCell}.gds`, macroGds, s.dir ?? undefined)) actions.toast(`Saved ${macroCell}.gds (the foundry macro)`);
      return;
    }
    if (!result) return;
    if (await (await backend()).saveFile(`${result.layout.name}.gds`, result.gds, s.dir ?? undefined)) actions.toast(`Saved ${result.layout.name}.gds`);
  };
  const downloadNetlist = async () => {
    if (!result) return;
    const lines = [`// Gate-level netlist of ${result.module} (Latchworks generic standard cells)`, `module ${result.module} (${result.netlist.ports.map((p) => p.name).join(", ")});`];
    for (const p of result.netlist.ports) lines.push(`  ${p.dir === "in" ? "input" : "output"} ${p.width > 1 ? `[${p.width - 1}:0] ` : ""}${p.name};`);
    for (const g of result.netlist.gates) lines.push(`  ${g.type} ${g.name} (${Object.entries(g.pins).map(([k, v]) => `.${k}(${v.replace(/^_/, "n_")})`).join(", ")});`);
    lines.push("endmodule", "");
    const s = useApp.getState();
    await (await backend()).saveFile(`${result.module}_gates.v`, lines.join("\n"), s.dir ?? undefined);
  };

  // The RTL as a LibreLane design folder, zipped (the same files as `cli export --format librelane`).
  const exportLibrelane = async () => {
    if (!pdk) return;
    const r = librelaneExport(rtl, pdk, clockMHz);
    if (!r.ok) {
      put({ macroProblem: { error: r.error, fix: r.fix } });
      showDock("foundry");
      return;
    }
    const top = r.fileName.replace(/-librelane\.zip$/, "");
    if (await (await backend()).saveFile(r.fileName, r.zip, useApp.getState().dir ?? undefined)) actions.toast(`Saved ${r.fileName}. Unpack it and run librelane config.json in ${top}/.`);
  };

  // The ribbon's Flow tab, the title bar and command search drive these; refs keep them current without re-registering.
  const showDock = (tab: DigitalDockTab) => {
    put({ dockTab: tab });
    flow().setBottomOpen?.(true);
  };
  const showFoundry = () => showDock("foundry");
  const inspectMacro = () => {
    flow().setBottomOpen?.(true);
    void pickMacroManifest();
  };
  const harden = () => {
    showFoundry();
    flow().setRightOpen?.(true);
    void hardenMacro(hardenSources(rtl), clockMHz);
  };
  const importMacro = () => {
    showFoundry();
    void importMacroFolder();
  };
  // The project folder's macros, listed again when the project's macro records change.
  useLocalMacros();
  // A ready macro on disk goes straight onto the Layout panel when the workspace opens.
  useAutoLoadMacroLayout(pdk?.id);
  const latest = useRef({ run, cancel, download, downloadNetlist, exportLibrelane, pickTemplate, setClockMHz, showFoundry, inspectMacro, harden, importMacro });
  latest.current = { run, cancel, download, downloadNetlist, exportLibrelane, pickTemplate, setClockMHz, showFoundry, inspectMacro, harden, importMacro };
  useEffect(() => {
    useDigitalFlow.setState({
      run: () => latest.current.run(),
      cancel: () => latest.current.cancel(),
      download: () => void latest.current.download(),
      netlist: () => void latest.current.downloadNetlist(),
      librelane: () => void latest.current.exportLibrelane(),
      pickTemplate: (id) => latest.current.pickTemplate(id),
      setClockMHz: (mhz) => latest.current.setClockMHz(mhz),
      showFoundry: () => latest.current.showFoundry(),
      inspectMacro: () => latest.current.inspectMacro(),
      harden: () => latest.current.harden(),
      cancelHarden: () => void cancelHarden(),
      importMacro: () => latest.current.importMacro(),
    });
    return () =>
      useDigitalFlow.setState({
        run: null,
        cancel: null,
        download: null,
        netlist: null,
        librelane: null,
        pickTemplate: null,
        setClockMHz: null,
        showFoundry: null,
        inspectMacro: null,
        harden: null,
        cancelHarden: null,
        importMacro: null,
        busy: false,
        hasResult: false,
        hasGds: false,
        canHarden: false,
      });
  }, []);
  const templateChoices = useMemo(
    () =>
      SHUTTLE_TEMPLATES.map((t) => ({
        id: t.id,
        name: t.name,
        die: `${t.dieWidth} × ${t.dieHeight} µm`,
        offered: !!offered[t.id],
        notes: `${t.notes}\n${t.dieWidth} × ${t.dieHeight} µm · power ${t.powerNets.join(" / ")}${t.requiredPins.length ? `\nPins: ${t.requiredPins.join(", ")}` : ""}`,
      })),
    [offered],
  );
  const dieText = pdk ? `${template.dieWidth} × ${template.dieHeight} µm · ${pdk.manifest.name}` : "";
  useEffect(
    () =>
      useDigitalFlow.setState({
        busy,
        hasResult: !!result,
        hasGds: view !== null,
        canHarden: !!stdCells,
        templateId,
        templateName: template.name,
        templateShortName: template.shortName ?? template.name,
        dieText,
        clockMHz,
        templates: templateChoices,
      }),
    [busy, result, view, stdCells, templateId, template.name, template.shortName, dieText, clockMHz, templateChoices],
  );

  if (!pdk) return <div className="silicon"><div className="si-start"><p>Open a project to use the digital flow.</p></div></div>;
  const kind = rtlFileKind(rtl.activeFile);
  const errorLine = kind === "sdc" ? null : extractVerilogErrorLine(error, rtl.activeText);
  const hidden = new Set<string>();
  if (!leftOpen) hidden.add("digital-files");
  if (!bottomOpen) hidden.add("digital-dock");
  if (!rightOpen) hidden.add("digital-layout");
  const panels: DockPanelDefs = {
    "digital-files": {
      render: () => (
        <aside className="browser card dg-left" aria-label="Files and macros">
          <PanelBoundary panel="digital-files" label="files">
            <FilesPanel rtl={rtl} pdkId={pdk.id} onOpen={openFile} onFiles={setFiles} onTop={(top) => setDigital({ top: top || undefined }, "digital-top")} />
          </PanelBoundary>
        </aside>
      ),
      boundary: "digital-left",
      popout: { width: 340, height: 680 },
    },
    "digital-editor": {
      render: () => (
        <main className="si-main card dg-code" aria-label="RTL editor">
          <DigitalEditorHead file={rtl.activeFile} kindLabel={kind ? RTL_KIND_LABEL[kind] : "Text"} />
          <div className="si-inset si-rtl">
            <VerilogEditor
              key={rtl.activeFile}
              className="si-rtl-editor"
              value={rtl.activeText}
              onChange={setFileText}
              errorLine={errorLine}
              errorText={error}
              ariaLabel={`${rtl.activeFile} (${kind ? RTL_KIND_LABEL[kind] : "text"})`}
              textareaProps={{ "data-digital": "source" }}
            />
            {error && (
              <div className="note bad si-rtl-error" role="alert">
                <Icon name="help" size={14} />
                <span className="note-text">{errorLine ? `Line ${errorLine}: ` : ""}{error}</span>
                <button className="icon small" title="Dismiss" aria-label="Dismiss the error" onClick={() => put({ error: null })}>
                  <Icon name="close" size={12} />
                </button>
              </div>
            )}
          </div>
        </main>
      ),
      boundary: "digital-code",
      popout: { width: 920, height: 700, title: `RTL · ${rtl.activeFile}` },
    },
    "digital-dock": {
      render: () => (
        <ResultsDock
          pdk={pdk}
          open
          busy={busy}
          run={run}
          harden={harden}
          importMacro={importMacro}
          clockMHz={clockMHz}
          templateName={template.name}
          hardenIsPrimary={!(rightOpen && !view)}
        />
      ),
      tabClass: "btab",
      popout: { width: 1000, height: 520 },
    },
    "digital-layout": {
      render: () => (
        <aside className="si-right card dg-layout" aria-label="Silicon layout">
          <PanelBoundary panel="digital-layout" label="layout">
            <LayoutPanel pdk={pdk} view={view} busy={busy} run={run} cancel={cancel} harden={harden} />
          </PanelBoundary>
        </aside>
      ),
      boundary: "digital-right",
      popout: { width: 760, height: 680 },
    },
  };
  return (
    <div className="silicon si-cards si-digital" data-digital="workspace">
      <DockLayout
        ws="digital"
        label="Digital workspace"
        panels={panels}
        hidden={hidden}
        collapsed={bottomOpen ? undefined : COLLAPSED_DOCK}
        maximizable
        onActivate={(id) => id === "digital-dock" && flow().setBottomOpen?.(true)}
        headerExtra={({ tabs }) =>
          tabs.includes("digital-dock") && digitalMax !== "digital-dock" ? (
            <button
              className="icon small"
              title={bottomOpen ? "Hide results (Ctrl+J)" : "Show results (Ctrl+J)"}
              aria-label={bottomOpen ? "Hide results" : "Show results"}
              onClick={() => flow().setBottomOpen?.(!bottomOpen)}
            >
              <Icon name={bottomOpen ? "down" : "up"} size={13} />
            </button>
          ) : null
        }
      />
    </div>
  );
}

const COLLAPSED_DOCK = new Set(["digital-dock"]);

type SourcesMenuTarget =
  | { kind: "module"; module: string; file: string; isTop: boolean }
  | { kind: "file"; file: string }
  | { kind: "folder"; ext: "v" | "sdc" }
  | { kind: "add" };

type SourcesMenu = SourcesMenuTarget & { x: number; y: number };

/** Filters a module hierarchy tree, keeping a branch whenever it or any descendant matches. */
function filterHierarchy(nodes: DesignHierarchyNode[], needle: string): DesignHierarchyNode[] {
  if (!needle) return nodes;
  const out: DesignHierarchyNode[] = [];
  for (const n of nodes) {
    const kids = filterHierarchy(n.children, needle);
    const selfHit =
      n.module.toLowerCase().includes(needle) ||
      (n.instance?.toLowerCase().includes(needle) ?? false) ||
      n.file.toLowerCase().includes(needle) ||
      (n.isTop && "top".includes(needle));
    if (selfHit || kids.length) out.push({ ...n, children: kids });
  }
  return out;
}

/** The left panel: Vivado-style Sources tree (Design Sources hierarchy, Constraints, Macros) in Schematic Browser chrome. */
function FilesPanel({ rtl, pdkId, onOpen, onFiles, onTop }: { rtl: DigitalFiles; pdkId: string; onOpen: (name: string) => void; onFiles: (files: Record<string, string>, active?: string, merge?: string) => void; onTop: (top: string) => void }) {
  const [query, setQuery] = useState("");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [adding, setAdding] = useState<{ name: string; initial: string; section: "design" | "constraints" } | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ file: string; rowKey: string } | null>(null);
  const [menu, setMenu] = useState<SourcesMenu | null>(null);
  const picker = useRef<HTMLInputElement>(null);
  const addBtn = useRef<HTMLButtonElement>(null);
  const macroRows = useMacroSyncRows(pdkId);
  const sources = rtl.fileList.filter(isRtlSource);
  const hierarchy = useMemo(() => buildDesignHierarchy(rtl.files, rtl.top), [rtl.files, rtl.top]);
  const needle = query.trim().toLowerCase();
  const shownRoots = useMemo(() => filterHierarchy(hierarchy.roots, needle), [hierarchy.roots, needle]);
  const shownExtras = useMemo(
    () =>
      needle
        ? hierarchy.extraFiles.filter((name) => {
            const k = rtlFileKind(name) ?? "verilog";
            return name.toLowerCase().includes(needle) || KIND_DETAIL[k].toLowerCase().includes(needle);
          })
        : hierarchy.extraFiles,
    [hierarchy.extraFiles, needle],
  );
  const shownConstraints = useMemo(
    () => (needle ? hierarchy.constraints.filter((name) => name.toLowerCase().includes(needle) || "sdc".includes(needle) || "constraints".includes(needle)) : hierarchy.constraints),
    [hierarchy.constraints, needle],
  );
  // The top module's own hardened macro shows as a dot on its row; only other macros get a list.
  const topMacro = macroRows.find((r) => r.cellName === rtl.top) ?? null;
  const otherMacros = macroRows.filter((r) => r !== topMacro);
  const showFilter = !!query || rtl.fileList.length + otherMacros.length > 8;

  const openMenu = (e: MouseEvent, item: SourcesMenuTarget) => {
    e.preventDefault();
    e.stopPropagation();
    // From the keyboard (Shift+F10, the Menu key) there is no pointer: open at the row.
    const at = e.clientX || e.clientY ? { x: e.clientX, y: e.clientY } : menuPointFor(e.currentTarget as Element);
    setMenu({ ...item, ...at });
  };
  const startNew = (ext: "v" | "sdc" = "v") => {
    const section = ext === "sdc" ? "constraints" : "design";
    const initial = uniqueRtlFileName(rtl.files, ext === "sdc" ? "constraints" : "new_module", ext);
    setProblem(null);
    setMenu(null);
    setAdding({ name: initial, initial, section });
  };
  const commitNew = () => {
    if (!adding) return;
    const name = adding.name.trim();
    const why = rtlFileNameProblem(name, rtl.files);
    if (why) return setProblem(why);
    onFiles({ ...rtl.files, [name]: newRtlFileText(name) }, name, "digital-files");
    setAdding(null);
    setProblem(null);
  };
  const onNewKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") {
      e.preventDefault();
      commitNew();
    } else if (e.key === "Escape") {
      e.preventDefault();
      setAdding(null);
      setProblem(null);
    }
  };
  const remove = (name: string) => {
    const { [name]: _gone, ...rest } = rtl.files;
    onFiles(rest, name === rtl.activeFile ? undefined : rtl.activeFile, "digital-files");
    setDeleting(null);
    actions.toast(`Deleted ${name}. It is removed from rtl/ when the project is saved.`);
  };
  const onImport = async (e: ChangeEvent<HTMLInputElement>) => {
    const list = [...(e.target.files ?? [])];
    e.target.value = "";
    if (!list.length) return;
    const next = { ...rtl.files };
    const added: string[] = [], replaced: string[] = [], skipped: string[] = [];
    for (const f of list) {
      const name = f.name.replace(/[^A-Za-z0-9_.-]+/g, "_").replace(/^[.-]+/, "");
      if (!isSafeRtlFileName(name) || f.size > MAX_RTL_FILE_BYTES) {
        skipped.push(f.name);
        continue;
      }
      (name in next ? replaced : added).push(name);
      next[name] = await f.text();
    }
    if (added.length || replaced.length) onFiles(next, added[0] ?? replaced[0], "digital-files");
    const parts = [added.length && `added ${added.join(", ")}`, replaced.length && `replaced ${replaced.join(", ")}`].filter(Boolean);
    actions.toast(
      `${parts.length ? `Imported: ${parts.join("; ")}.` : "Nothing imported."}${skipped.length ? ` Skipped ${skipped.join(", ")}: import .v, .sv, .vh, .svh or .sdc files under 8 MB.` : ""}`,
    );
  };

  const renderNewInput = (section: "design" | "constraints") =>
    adding?.section === section ? (
      <>
        <div className="dg-new-wrap">
          <input
            className="field-input dg-new-input"
            autoFocus
            aria-label="New file name"
            aria-invalid={!!problem}
            data-digital="new-file-name"
            value={adding.name}
            onChange={(e) => (setAdding({ ...adding, name: e.target.value }), setProblem(null))}
            onKeyDown={onNewKey}
            onBlur={() => !problem && adding.name === adding.initial && setAdding(null)}
            onFocus={(e) => e.target.setSelectionRange(0, e.target.value.lastIndexOf("."))}
          />
        </div>
        {problem && (
          <div className="note bad dg-note" role="alert">
            <Icon name="help" size={14} />
            <span className="note-text">{problem}</span>
          </div>
        )}
      </>
    ) : null;

  const confirmRow = (file: string) => (
    <TreeConfirm name={file} action="Delete" data={{ "data-digital": "confirm-delete" }} onConfirm={() => remove(file)} onCancel={() => setDeleting(null)} />
  );
  const deleteAction = (file: string, rowKey: string, lastSource: boolean) =>
    lastSource ? undefined : <TreeAction icon="trash" label={`Delete ${file}`} onClick={() => setDeleting({ file, rowKey })} />;

  const renderFlatFile = (name: string, rowKey: string) => {
    const k = rtlFileKind(name) ?? "verilog";
    const lastSource = isRtlSource(name) && sources.length <= 1;
    const on = name === rtl.activeFile;
    if (deleting?.rowKey === rowKey) return <Fragment key={rowKey}>{confirmRow(name)}</Fragment>;
    return (
      <TreeRow
        key={rowKey}
        icon={KIND_ICON[k]}
        name={name}
        selected={on}
        strong={on}
        title={`rtl/${name}`}
        main={{ role: "option", "aria-selected": on, "data-file": name }}
        onClick={() => onOpen(name)}
        onContextMenu={(e) => openMenu(e, { kind: "file", file: name })}
        actions={deleteAction(name, rowKey, lastSource)}
      />
    );
  };

  const renderModuleNode = (node: DesignHierarchyNode): ReactNode => {
    const hasKids = node.children.length > 0;
    const expanded = !!needle || !collapsed[node.key];
    const on = node.file === rtl.activeFile;
    const lastSource = isRtlSource(node.file) && sources.length <= 1;
    const rowKey = `mod:${node.key}`;
    const row =
      deleting?.rowKey === rowKey ? (
        confirmRow(node.file)
      ) : (
        <TreeRow
          icon="verilog"
          name={
            node.instance ? (
              <>
                {node.instance} <span className="dg-mod-sep">:</span> {node.module}
              </>
            ) : (
              node.module
            )
          }
          tag={
            node.isTop && hierarchy.roots.length > 1 ? (
              <span className="to-st dg-top-pill" data-digital="top-badge" title={rtl.topChosen ? "Chosen top module" : "Auto-detected top module"}>
                Top
              </span>
            ) : undefined
          }
          selected={on}
          strong={on || node.isTop}
          title={`${node.instance ? `${node.instance} : ${node.module}` : node.module} (rtl/${node.file})${node.isTop ? " — Top module" : ""} · Right-click for options`}
          main={{ role: "option", "aria-selected": on, "data-file": node.file, "data-module": node.module }}
          onClick={() => onOpen(node.file)}
          onContextMenu={(e) => openMenu(e, { kind: "module", module: node.module, file: node.file, isTop: node.isTop })}
          toggle={hasKids ? { expanded, label: node.module, onToggle: () => setCollapsed((c) => ({ ...c, [node.key]: !c[node.key] })) } : undefined}
          end={
            node.isTop && topMacro ? (
              <button
                className={`dg-macro-dot ${MACRO_SYNC_BADGE[topMacro.status.state].tone}`}
                data-digital="top-macro"
                data-macro-sync={topMacro.status.state}
                aria-label={`Hardened macro ${topMacro.cellName}: ${MACRO_SYNC_BADGE[topMacro.status.state].label}`}
                title={`Hardened macro: ${MACRO_SYNC_BADGE[topMacro.status.state].label}. ${topMacro.status.message}${topMacro.status.fix ? ` ${topMacro.status.fix}` : ""} Click to open it.`}
                disabled={!topMacro.shared && !topMacro.local?.manifest}
                onClick={() => openMacro(topMacro)}
              />
            ) : undefined
          }
          actions={deleteAction(node.file, rowKey, lastSource)}
        />
      );
    return (
      <TreeBranch key={rowKey} row={row} expanded={expanded}>
        {node.children.map(renderModuleNode)}
      </TreeBranch>
    );
  };

  const menuLastSource = menu && "file" in menu ? isRtlSource(menu.file) && sources.length <= 1 : false;
  const showConstraints = !!shownConstraints.length || adding?.section === "constraints";
  const showMacros = needle ? otherMacros.some((r) => r.cellName.toLowerCase().includes(needle)) : otherMacros.length > 0;

  return (
    <div className="dg-files-panel">
      <div className="card-head">
        <b>Files</b>
        <span className="card-head-end">
          <button
            ref={addBtn}
            className="icon small"
            title="New or import a file (.v, .sv, .vh, .svh or .sdc)"
            aria-label="Add a file"
            aria-haspopup="menu"
            data-digital="add-file"
            onClick={(e) => {
              const r = e.currentTarget.getBoundingClientRect();
              setMenu(menu?.kind === "add" ? null : { kind: "add", x: Math.max(8, r.right - 200), y: r.bottom + 4 });
            }}
          >
            <Icon name="plus" size={14} />
          </button>
          <input ref={picker} type="file" multiple hidden accept=".v,.sv,.vh,.svh,.sdc" data-digital="import-input" onChange={(e) => void onImport(e)} />
        </span>
      </div>
      {showFilter && <TreeFilter value={query} onChange={setQuery} label="Filter files" placeholder="Filter files" />}
      <div className="tree">
        <TreeSection label="Sources" role="listbox" data={{ "data-digital": "files" }} forceOpen={needle ? true : undefined} onContextMenu={(e) => openMenu(e, { kind: "folder", ext: "v" })}>
          {shownRoots.map(renderModuleNode)}
          {shownExtras.map((name) => renderFlatFile(name, `extra:${name}`))}
          {!shownRoots.length && !shownExtras.length && needle && <TreeNote>No matching sources</TreeNote>}
          {renderNewInput("design")}
        </TreeSection>
        {showConstraints && (
          <TreeSection label="Constraints" role="listbox" data={{ "data-digital": "constraints" }} forceOpen={needle || adding?.section === "constraints" ? true : undefined} onContextMenu={(e) => openMenu(e, { kind: "folder", ext: "sdc" })}>
            {shownConstraints.map((name) => renderFlatFile(name, `sdc:${name}`))}
            {renderNewInput("constraints")}
          </TreeSection>
        )}
        {showMacros && (
          <TreeSection label="Macros" forceOpen={needle ? true : undefined}>
            <MacroList pdkId={pdkId} filter={query} exclude={topMacro ? [topMacro.cellName] : []} />
          </TreeSection>
        )}
      </div>
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          className="dg-ctx-menu"
          label="Sources"
          data={{ "data-digital": "sources-menu" }}
          ignoreOutside={menu.kind === "add" ? addBtn : undefined}
          onClose={() => setMenu(null)}
          items={
            menu.kind === "module"
              ? [
                  { label: "Open", id: "open", onClick: () => onOpen(menu.file) },
                  { type: "divider" },
                  {
                    label: menu.module === rtl.top && rtl.topChosen ? "Top module" : "Set as Top",
                    data: { "data-digital": "set-as-top" },
                    checked: menu.module === rtl.top && rtl.topChosen ? true : undefined,
                    disabled: menu.module === rtl.top && rtl.topChosen,
                    disabledReason: "This is the top module already",
                    onClick: () => onTop(menu.module),
                  },
                  rtl.topChosen && { label: "Auto-detect Top", data: { "data-digital": "auto-top" }, onClick: () => onTop("") },
                  { type: "divider" },
                  { label: `Delete ${menu.file}`, danger: true, disabled: menuLastSource, disabledReason: "Keep at least one Verilog source file", onClick: () => remove(menu.file) },
                ]
              : menu.kind === "file"
                ? [
                    { label: "Open", id: "open", onClick: () => onOpen(menu.file) },
                    { type: "divider" },
                    { label: `Delete ${menu.file}`, danger: true, disabled: menuLastSource, disabledReason: "Keep at least one Verilog source file", onClick: () => remove(menu.file) },
                  ]
                : menu.kind === "add"
                  ? [
                      { label: "New Verilog file…", data: { "data-digital": "new-file" }, onClick: () => startNew("v") },
                      { label: "New constraints…", data: { "data-digital": "new-constraints" }, onClick: () => startNew("sdc") },
                      { type: "divider" },
                      { label: "Import files…", data: { "data-digital": "import-files" }, onClick: () => picker.current?.click() },
                    ]
                  : [{ label: menu.ext === "sdc" ? "New constraints (.sdc)…" : "New Verilog file (.v)…", onClick: () => startNew(menu.ext) }]
          }
        />
      )}
    </div>
  );
}

/** The right panel: the silicon (the foundry macro or the Instant Preview), or how to make some. */
function LayoutPanel({ pdk, view, busy, run, cancel, harden }: { pdk: Pdk; view: "foundry" | "preview" | null; busy: boolean; run: () => void; cancel: () => void; harden: () => void }) {
  const result = useDigitalRun((s) => s.result);
  const macroLayout = useDigitalRun((s) => s.macroLayout);
  const macroCell = useDigitalRun((s) => s.macroLayoutCell);
  const loading = useDigitalRun((s) => s.macroLayoutLoading);
  const hardening = useDigitalRun((s) => s.macroBusy === "harden");
  const stdCells = pdk.layout?.stdCells;
  const put = (patch: Partial<DigitalRunState>) => useDigitalRun.setState(patch);
  return (
    <div className="dg-layout-panel">
      <div className="card-head">
        <b>Layout</b>
        <span className="card-head-end">
          {macroLayout && result && (
            <span className="seg small si-view-seg" role="tablist" aria-label="Layout view" data-digital="canvas-view">
              <button role="tab" aria-selected={view === "foundry"} className={view === "foundry" ? "on" : ""} data-digital="view-foundry" title="The hardened macro's foundry GDS" onClick={() => put({ canvasView: "foundry" })}>Foundry</button>
              <button role="tab" aria-selected={view === "preview"} className={view === "preview" ? "on" : ""} data-digital="view-preview" title={PREVIEW_TITLE} onClick={() => put({ canvasView: "preview" })}>Preview</button>
            </span>
          )}
          <button className="x" title="Hide the layout (Ctrl+Shift+B)" aria-label="Hide the layout" onClick={() => flow().setRightOpen?.(false)}>×</button>
        </span>
      </div>
      <div className="si-stage dg-stage">
        {view ? (
          <>
            {view === "foundry" && macroLayout ? <LayoutCanvas key={`foundry-${macroCell}`} layout={macroLayout} readOnly /> : result && <LayoutCanvas key="preview" layout={result.layout} readOnly />}
            <div className="si-stage-badge">
              {view === "foundry" ? (
                <span className="tag good" data-digital="foundry-badge" title={`macros/${macroCell}/${macroCell}.gds, hardened onto the PDK's own standard cells: real foundry geometry`}>
                  Foundry · {macroCell} ({stdCells?.libraryName ?? pdk.manifest.name})
                </span>
              ) : (
                <span className="tag warn" data-digital="preview-badge" title={PREVIEW_TITLE}>Instant Preview (estimate only)</span>
              )}
            </div>
          </>
        ) : (
          <div className="si-empty-state" data-digital="layout-empty">
            {stdCells ? (
              <>
                <p>
                  {hardening
                    ? `Hardening the RTL onto ${stdCells.libraryName}: synthesis, placement, routing and timing.`
                    : loading
                      ? `Reading ${loading}'s foundry layout.`
                      : busy
                        ? "Synthesizing, placing and routing the RTL onto generic cells."
                        : <><b>Harden</b> maps the RTL onto {stdCells.libraryName}, the PDK's qualified standard cells, and shows the foundry layout here. <b>Instant Preview</b> is a fast estimate on generic cells.</>}
                </p>
                <div className="si-empty-actions">
                  {busy ? (
                    <button className="ghost" data-digital="cancel" onClick={cancel}>Cancel preview</button>
                  ) : (
                    <button className="ghost" data-digital="run" disabled={hardening} onClick={run}>Instant Preview</button>
                  )}
                  {hardening ? (
                    <button className="ghost" data-digital="cancel-harden-center" onClick={() => void cancelHarden()}>Cancel hardening</button>
                  ) : (
                    <button className="primary" data-digital="harden-center" onClick={harden}>Harden</button>
                  )}
                </div>
              </>
            ) : (
              <>
                <p>{busy ? "Synthesizing, placing and routing the RTL onto generic cells." : "Run the Instant Preview to synthesize the RTL onto generic cells and estimate its area, timing and power."}</p>
                {busy ? (
                  <button className="ghost" data-digital="cancel" onClick={cancel}>Cancel</button>
                ) : (
                  <button className="primary" data-digital="run" onClick={run}>Run preview</button>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

const DOCK_TABS: { id: DigitalDockTab; label: string; icon: IconName }[] = [
  { id: "summary", label: "Summary", icon: "table" },
  { id: "precheck", label: "Precheck", icon: "checks" },
  { id: "foundry", label: "Foundry", icon: "chip" },
  { id: "macro", label: "Macro", icon: "block" },
];

/** The results dock under the editor, in the schematic's Results chrome. */
function ResultsDock(props: {
  pdk: Pdk;
  open: boolean;
  busy: boolean;
  run: () => void;
  harden: () => void;
  importMacro: () => void;
  clockMHz: number;
  templateName: string;
  hardenIsPrimary: boolean;
}) {
  const { pdk, open } = props;
  const dockTab = useDigitalRun((s) => s.dockTab);
  const macro = useDigitalRun((s) => s.macro);
  const precheck = useDigitalRun((s) => s.precheck);
  const hardening = useDigitalRun((s) => s.macroBusy === "harden");
  const failed = precheck?.items.filter((i) => i.status === "fail").length ?? 0;
  // The Macro tab exists only while a manifest is open.
  const tab = dockTab === "macro" && !macro ? "foundry" : dockTab;
  const pick = (t: DigitalDockTab) => {
    useDigitalRun.setState({ dockTab: t });
    flow().setBottomOpen?.(true);
  };
  return (
    <div className="bottom card dg-dock" data-digital="dock">
      <div className="bottom-bar">
        <div className="bottom-tabs" role="tablist" aria-label="Digital results">
          {DOCK_TABS.filter((t) => t.id !== "macro" || macro).map((t) => {
            const on = open && tab === t.id;
            return (
              <button key={t.id} role="tab" aria-selected={on} className={`btab${on ? " on" : ""}`} title={t.label} data-digital={`${t.id}-tab`} onClick={() => pick(t.id)}>
                <Icon name={t.icon} size={15} />
                <span className="btab-label">{t.id === "macro" && macro ? `Macro · ${macro.cellName}` : t.label}</span>
                {t.id === "precheck" && precheck && !precheck.pass && failed > 0 && <span className="count error" aria-label={`${failed} to fix`}>{failed}</span>}
                {t.id === "foundry" && hardening && <span className="count warn" aria-label="Hardening">…</span>}
              </button>
            );
          })}
        </div>
      </div>
      {open && (
        <div className="bottom-body dg-dock-body">
          <PanelBoundary key={tab} panel={`digital-${tab}`} label={`${tab} results`}>
            <div className="si-pane dg-pane">
              {tab === "summary" && <SummaryTab clockMHz={props.clockMHz} pdk={pdk} templateName={props.templateName} busy={props.busy} run={props.run} />}
              {tab === "precheck" && <PrecheckTab precheck={precheck} busy={props.busy} run={props.run} />}
              {tab === "foundry" && <FoundryPane pdk={pdk} onHarden={props.harden} onImport={props.importMacro} primary={props.hardenIsPrimary} />}
              {tab === "macro" && macro && <MacroInspector macro={macro} />}
            </div>
          </PanelBoundary>
        </div>
      )}
    </div>
  );
}

/** Summary: the Instant Preview's figures, its standard cells and its path, warnings and log side by side. */
function SummaryTab({ clockMHz, pdk, templateName, busy, run }: { clockMHz: number; pdk: Pdk; templateName: string; busy: boolean; run: () => void }) {
  const result = useDigitalRun((s) => s.result);
  const st = result?.stats;
  if (!result || !st)
    return (
      <div className="dg-empty" data-digital="summary">
        <div className="si-none">
          <Icon name="table" size={14} />
          <span>{busy ? "The Instant Preview is running." : "Run the Instant Preview to see its area, timing and power estimate here."}</span>
        </div>
        {!busy && <button className="ghost small" onClick={run}>Instant Preview</button>}
      </div>
    );
  const cellsByType = Object.entries(st.byType).sort((a, b) => b[1] - a[1]);
  const maxCount = cellsByType[0]?.[1] || 1;
  const utilPct = st.dieArea > 0 ? (st.cellArea / st.dieArea) * 100 : 0;
  const timingFail = Number.isFinite(st.fmaxMHz) && st.fmaxMHz < clockMHz;
  const fmaxText = Number.isFinite(st.fmaxMHz) ? `${st.fmaxMHz.toFixed(0)} MHz` : "∞";
  return (
    <div className="dg-cols dg-cols-summary" data-digital="summary">
      <section className="dg-col" aria-label="Estimate">
        <div className="si-target" title={`${result.module} on ${pdk.manifest.name} (${templateName})`}>
          <Icon name="chip" size={14} />
          <b>{result.module}</b>
          <span className="tag warn" title={PREVIEW_TITLE}>Estimate only</span>
        </div>
        <div className="si-kpis">
          <div className={`si-kpi${timingFail ? " bad" : ""}`} title={timingFail ? `Slower than the ${clockMHz} MHz target clock` : `Meets the ${clockMHz} MHz target clock`}>
            <span className="si-kpi-label">Max clock</span>
            <span className="si-kpi-val">{fmaxText}</span>
            <span className="si-kpi-sub">{st.criticalPathPs.toFixed(0)} ps path{timingFail ? ` · < ${clockMHz} MHz` : ""}</span>
          </div>
          <div className="si-kpi" title={`Dynamic ${st.power.dynamicUw.toFixed(2)} µW @ ${clockMHz} MHz, leakage ${st.power.leakageUw.toFixed(3)} µW`}>
            <span className="si-kpi-label">Est. power</span>
            <span className="si-kpi-val">{st.power.totalUw.toFixed(2)} µW</span>
            <span className="si-kpi-sub">{st.power.dynamicUw.toFixed(2)} dyn · {st.power.leakageUw.toFixed(2)} leak</span>
          </div>
          <div className="si-kpi" title={`Cell area ${st.cellArea.toFixed(0)} µm² inside ${st.dieArea.toFixed(0)} µm² placed die`}>
            <span className="si-kpi-label">Cell area</span>
            <span className="si-kpi-val">{st.cellArea.toFixed(0)} µm²</span>
            <span className="si-kpi-sub">{utilPct.toFixed(1)}% of {st.dieArea.toFixed(0)} µm²</span>
          </div>
          <div className="si-kpi" title={`${st.cellCount} standard cells (${st.transistors} transistors)`}>
            <span className="si-kpi-label">Cells</span>
            <span className="si-kpi-val">{st.cellCount}</span>
            <span className="si-kpi-sub">{st.transistors} transistors</span>
          </div>
        </div>
      </section>
      <section className="dg-col" aria-label="Standard cells">
        <div className="si-sec-h"><span>Standard cells</span><span className="si-n">{cellsByType.length} types</span></div>
        <table className="si-table static">
          <thead><tr><th>Cell</th><th className="si-meter-col">Count</th><th className="num" title="Transistors">MOS</th></tr></thead>
          <tbody>
            {cellsByType.map(([t, n]) => (
              <tr key={t}>
                <td>{t}</td>
                <td>
                  <span className="si-meter si-meter-compact">
                    <span className="si-meter-track"><i style={{ width: `${Math.max(4, (n / maxCount) * 100)}%` }} /></span>
                    <span className="num">{n}</span>
                  </span>
                </td>
                <td className="num si-dim">{(STD_CELLS[t]?.transistors ?? 0) * n}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <td>Total</td>
              <td className="num">{st.cellCount}</td>
              <td className="num">{st.transistors}</td>
            </tr>
          </tfoot>
        </table>
      </section>
      <section className="dg-col" aria-label="Path, warnings and log">
        <div className="si-discs">
          <details open>
            <summary>
              <Icon name="right" size={11} />
              <b>Critical path</b>
              <span className="si-res">{st.criticalPathPs.toFixed(0)} ps</span>
            </summary>
            <div className="si-disc-body">
              <div className="si-path-code">{st.criticalPath.slice(-6).join(" → ") || "—"}</div>
              <span className="muted small">Estimated from τ = {st.tauPs.toFixed(1)} ps/inv and generic standard cells @ {clockMHz} MHz.</span>
            </div>
          </details>
          {result.warnings.length > 0 && (
            <details>
              <summary>
                <Icon name="right" size={11} />
                <b>Warnings</b>
                <span className="si-res warn">{result.warnings.length}</span>
              </summary>
              <div className="si-disc-body">
                <ul className="si-warn-list">
                  {result.warnings.map((w, i) => <li key={i}>{w}</li>)}
                </ul>
              </div>
            </details>
          )}
          <details>
            <summary>
              <Icon name="right" size={11} />
              <b>Flow log</b>
              <span className="si-res">{result.log.length}</span>
            </summary>
            <div className="si-disc-body">
              {result.log.map((l, i) => <div key={i} className="small">{l}</div>)}
            </div>
          </details>
        </div>
      </section>
    </div>
  );
}

/** Precheck: the shuttle's verdict and target on the left, every check across the rest. */
function PrecheckTab({ precheck, busy, run }: { precheck: PrecheckResult | null; busy: boolean; run: () => void }) {
  if (!precheck)
    return (
      <div className="dg-empty" data-digital="precheck">
        <div className="si-none">
          <Icon name="checks" size={14} />
          <span>{busy ? "The Instant Preview is running." : "Run the Instant Preview to check the layout against the shuttle's tapeout rules."}</span>
        </div>
        {!busy && <button className="ghost small" onClick={run}>Instant Preview</button>}
      </div>
    );
  const t = precheck.template;
  const counts = { pass: 0, fail: 0, warn: 0, skip: 0 } as Record<string, number>;
  for (const i of precheck.items) counts[i.status] = (counts[i.status] ?? 0) + 1;
  return (
    <div className="dg-cols dg-cols-side" data-digital="precheck">
      <section className="dg-col" aria-label="Shuttle">
        <div className="si-sec-h"><span>Tapeout precheck</span></div>
        <div className={`si-badge ${precheck.pass ? "good" : "bad"}`}>{precheck.summary}</div>
        <div className="si-kv"><span>Shuttle</span><span className="si-res">{t.name}</span></div>
        <div className="si-kv"><span>Die</span><span className="si-res">{t.dieWidth} × {t.dieHeight} µm</span></div>
        <div className="si-kv"><span>Power</span><span className="si-res">{t.powerNets.join(" / ")}</span></div>
        {t.requiredPins.length > 0 && <div className="si-kv"><span>Pins</span><span className="si-res" title={t.requiredPins.join(", ")}>{t.requiredPins.length}</span></div>}
        <div className="si-kv"><span>Checks</span><span className="si-res">{counts.pass} pass · {counts.fail} fail{counts.warn ? ` · ${counts.warn} warn` : ""}</span></div>
      </section>
      <section className="dg-col" aria-label="Checks">
        <ul className="si-checklist dg-checklist">
          {precheck.items.map((i) => (
            <li key={i.id} className={i.status}>
              <span className="si-check-icon">{STATUS_ICON[i.status]}</span>
              <span><b>{i.label}</b><br /><span className="muted small">{i.detail}</span></span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

export default DigitalWorkspace;
