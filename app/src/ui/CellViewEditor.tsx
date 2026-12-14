// The view editor: a cell's behavioural (Verilog), SPICE (.subckt) and extracted (PEX) views, one
// at a time, with their ports checked against the cell's. Verilog is edited in the VerilogEditor;
// SPICE in a monospaced editor; an extracted view is read-only (it is written by the extraction),
// with Copy and Re-extract. Edits are saved as they are typed (one undo step per view while typing).
// Opened from the Browser (a view's row, "Add view…") and by a new behavioural or SPICE cell.

import { useMemo } from "react";
import { rewriteSubcktPorts, VIEW_KIND_LABEL } from "../../../core/model/cell-views.ts";
import { cellPorts } from "../../../core/model/symbols.ts";
import { parseVerilog } from "../../../core/verilog.ts";
import type { CellView } from "../../../core/model/types.ts";
import { viewPortLine } from "../model/cell-views-ui.ts";
import { extractVerilogErrorLine } from "../model/verilog-highlight.ts";
import { actions, derived, useApp } from "../store.ts";
import { copyText } from "./show-in.ts";
import { Icon } from "./Icon.tsx";
import { VerilogEditor } from "./VerilogEditor.tsx";
import "./cell-views.css";

const close = () => useApp.setState({ modal: null, viewEditor: null });

/** Re-runs the extraction that wrote an extracted view (the built-in one, or Magic's). */
async function reextract(view: CellView) {
  const { pexTools } = await import("../model/pex-tools.ts");
  if (view.id === "extracted-signoff") {
    await pexTools.runSignoffPex();
    pexTools.adoptSignoffPex();
  } else await pexTools.extract();
}

export function CellViewEditorBody() {
  useApp((s) => s.project);
  const viewId = useApp((s) => s.viewEditor);
  const d = derived();
  const cell = d?.cell;
  const views = cell?.views ?? [];
  const view = views.find((v) => v.id === viewId) ?? views[0];
  const verilogError = useMemo(() => {
    if (view?.kind !== "behavioral") return null;
    try {
      parseVerilog(view.code);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  }, [view?.kind, view?.code]);
  if (!cell) return null;
  const save = (patch: Partial<CellView>) => view && actions.saveCellView({ ...view, ...patch });
  const sync = view ? viewPortLine(cell, view) : null;
  const readOnly = view?.kind === "extracted";

  return (
    <div className="cv-editor" data-cell-view-editor={cell.name}>
      <nav className="cv-list" aria-label="Views">
        {views.map((v) => (
          <button key={v.id} className={`cv-item${v.id === view?.id ? " on" : ""}`} aria-current={v.id === view?.id} data-view-id={v.id} onClick={() => useApp.setState({ viewEditor: v.id })}>
            <Icon name={v.kind === "behavioral" ? "verilog" : "block"} size={14} />
            <span className="cv-item-name">{v.name || v.id}</span>
            <span className="cv-tag">{v.kind === "behavioral" ? "RTL" : v.kind === "extracted" ? "PEX" : "SPICE"}</span>
          </button>
        ))}
        <div className="cv-add">
          <button className="ghost small" data-add-view="behavioral" onClick={() => actions.addCellView("behavioral")}>+ Behavioural</button>
          <button className="ghost small" data-add-view="spice" onClick={() => actions.addCellView("spice")}>+ SPICE</button>
        </div>
      </nav>
      <section className="cv-main">
        {!view ? (
          <div className="cv-empty">
            <p>{cell.name} has no views besides its schematic yet.</p>
            <div className="row" style={{ gap: 6 }}>
              <button className="primary small" onClick={() => actions.addCellView("behavioral")}>Add a Verilog view</button>
              <button className="ghost small" onClick={() => actions.addCellView("spice")}>Add a SPICE view</button>
            </div>
          </div>
        ) : (
          <>
            <div className="cv-head">
              <input className="cv-name" value={view.name} spellCheck={false} aria-label="View name" data-view-name onChange={(e) => save({ name: e.target.value })} />
              <span className="cv-kind">{VIEW_KIND_LABEL[view.kind]}</span>
              <span className="cv-head-end">
                <button className="icon small" title="Copy the text" aria-label="Copy the text" onClick={() => void copyText(view.code, "View copied")}>
                  <Icon name="copy" size={14} />
                </button>
                {view.kind === "extracted" && (
                  <button className="ghost small" title="Extract the layout again and replace this view" onClick={() => void reextract(view)}>Re-extract</button>
                )}
                {view.kind === "spice" && (
                  <button className="ghost small" title="Write the cell's ports on the .subckt line" onClick={() => save({ code: rewriteSubcktPorts(view.code, cell.name, cellPorts(cell).map((p) => p.name), view.subckt) })} disabled={!cellPorts(cell).length || !!sync?.ok}>
                    Use the cell's ports
                  </button>
                )}
                <button className="ghost small danger" data-delete-view={view.id} onClick={() => actions.removeCellView(view.id)}>Delete</button>
              </span>
            </div>
            {sync && (
              <p className={`cv-sync ${sync.ok ? "ok" : "warn"}`} data-port-sync={sync.ok ? "ok" : "differs"}>
                <Icon name={sync.ok ? "check" : "help"} size={13} />
                <span>{sync.text}</span>
              </p>
            )}
            <div className="cv-code">
              {view.kind === "behavioral" ? (
                <VerilogEditor value={view.code} onChange={(code) => save({ code })} errorLine={extractVerilogErrorLine(verilogError, view.code)} errorText={verilogError} ariaLabel={`${view.name} Verilog`} />
              ) : (
                <textarea className="cv-spice" value={view.code} readOnly={readOnly} spellCheck={false} aria-label={`${view.name} SPICE`} data-view-code={view.id} onChange={(e) => save({ code: e.target.value })} />
              )}
            </div>
            {readOnly && <p className="cv-note"><Icon name="help" size={13} /><span>Written by the extraction; Re-extract replaces it.</span></p>}
          </>
        )}
      </section>
      <div className="dialog-foot cv-foot">
        <button className="primary" onClick={close}>Done</button>
      </div>
    </div>
  );
}
