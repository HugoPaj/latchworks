// Interactive Custom Symbol Editor for hierarchical block cells.
// Lets designers choose a preset (Rectangle, Op-Amp, Buffer, Inverter, MUX, Circle),
// drag port pins onto any 10 px grid point, and customize symbol dimensions.

import { useRef, useState } from "react";
import { blockLayout, buildSymbolPreset, cellPorts, DEFAULT_VERILOG } from "../../../core/model/symbols.ts";
import { snap, uid, type CellView, type CustomSymbol, type SymbolPreset } from "../../../core/model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { Select } from "./Select.tsx";

const PRESETS: { id: SymbolPreset; label: string }[] = [
  { id: "rect", label: "Rectangle" },
  { id: "opamp", label: "Op-Amp" },
  { id: "buffer", label: "Buffer" },
  { id: "inverter", label: "Inverter" },
  { id: "mux", label: "MUX" },
  { id: "circle", label: "Circle / RF" },
];

export function SymbolEditorBody() {
  useApp((s) => s.project);
  const d = derived();
  if (!d) return null;
  const ports = cellPorts(d.cell);
  const initial: CustomSymbol = d.cell.symbol
    ? JSON.parse(JSON.stringify(d.cell.symbol))
    : buildSymbolPreset("rect", ports);
  const [mode, setMode] = useState<"symbol" | "views">("symbol");
  const [sym, setSym] = useState<CustomSymbol>(initial);
  const [views, setViews] = useState<CellView[]>(() => JSON.parse(JSON.stringify(d.cell.views ?? [])));
  const [dragPin, setDragPin] = useState<string | null>(null);
  const svgRef = useRef<SVGSVGElement>(null);

  const viewHalf = 110;
  const toLocal = (clientX: number, clientY: number) => {
    const el = svgRef.current;
    if (!el) return { x: 0, y: 0 };
    const r = el.getBoundingClientRect();
    const x = ((clientX - r.left) / r.width) * (viewHalf * 2) - viewHalf;
    const y = ((clientY - r.top) / r.height) * (viewHalf * 2) - viewHalf;
    return { x: Math.max(-100, Math.min(100, snap(x))), y: Math.max(-100, Math.min(100, snap(y))) };
  };

  const applyPreset = (preset: SymbolPreset) => {
    setSym(buildSymbolPreset(preset, ports));
  };

  const layout = blockLayout({ ...d.cell, symbol: sym });

  return (
    <div className="sym-editor">
      <div className="row-between" style={{ gap: 8, marginBottom: 10 }}>
        <div className="seg" role="tablist">
          <button role="tab" aria-selected={mode === "symbol"} className={mode === "symbol" ? "on" : ""} onClick={() => setMode("symbol")}>Symbol</button>
          <button role="tab" aria-selected={mode === "views"} className={mode === "views" ? "on" : ""} onClick={() => setMode("views")}>
            Alternate views ({views.length})
          </button>
        </div>
        {mode === "symbol" && (
          <button
            className="ghost small"
            onClick={() => {
              actions.setCellSymbol(undefined);
              useApp.setState({ modal: null });
            }}
          >
            Use auto box
          </button>
        )}
      </div>

      {mode === "views" ? (
        <div>
          <p className="muted small" style={{ marginBottom: 8 }}>
            Add alternate simulation views (<b>Behavioral Verilog</b> or <b>Post-Layout Extracted PEX SPICE</b>) for <b>{d.cell.name}</b>. Any testbench instantiating this block can switch views in one click.
          </p>
          <div className="row" style={{ gap: 6, marginBottom: 10 }}>
            <button
              className="ghost small"
              onClick={() =>
                setViews((v) => [
                  ...v,
                  { id: uid("v"), name: "behavioral", kind: "behavioral", code: DEFAULT_VERILOG },
                ])
              }
            >
              + Add Verilog behavioral view
            </button>
            <button
              className="ghost small"
              onClick={() =>
                setViews((v) => [
                  ...v,
                  {
                    id: uid("v"),
                    name: "extracted",
                    kind: "extracted",
                    code: `.subckt ${d.cell.name}_pex ${ports.map((p) => p.name).join(" ")}\n* Paste post-layout PEX netlist here\n.ends`,
                  },
                ])
              }
            >
              + Add PEX / SPICE view
            </button>
          </div>
          {views.map((v, idx) => (
            <div key={v.id} style={{ border: "1px solid var(--line)", borderRadius: 6, padding: 8, marginBottom: 8 }}>
              <div className="row-between" style={{ gap: 6, marginBottom: 6 }}>
                <input
                  value={v.name}
                  style={{ width: 150 }}
                  onChange={(e) => setViews((list) => list.map((x, k) => (k === idx ? { ...x, name: e.target.value } : x)))}
                />
                <Select
                  value={v.kind}
                  onChange={(e) => setViews((list) => list.map((x, k) => (k === idx ? { ...x, kind: e.target.value as CellView["kind"] } : x)))}
                >
                  <option value="behavioral">Behavioral (Verilog)</option>
                  <option value="extracted">Extracted (PEX SPICE)</option>
                  <option value="spice">SPICE (.subckt)</option>
                </Select>
                <button className="x" title="Remove view" onClick={() => setViews((list) => list.filter((_, k) => k !== idx))}>×</button>
              </div>
              <textarea
                className="points"
                rows={5}
                value={v.code}
                spellCheck={false}
                onChange={(e) => setViews((list) => list.map((x, k) => (k === idx ? { ...x, code: e.target.value } : x)))}
              />
            </div>
          ))}
          {views.length === 0 && <p className="muted small">No alternate views yet. This block always uses its transistor-level schematic.</p>}
          <div className="dialog-foot">
            <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
            <button
              className="primary"
              onClick={() => {
                actions.setCellViews(views);
                useApp.setState({ modal: null });
              }}
            >
              Save views
            </button>
          </div>
        </div>
      ) : (
        <>
          <div className="row-between" style={{ gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
            <div className="seg" role="group" aria-label="Symbol preset">
              {PRESETS.map((p) => (
                <button key={p.id} className={sym.preset === p.id ? "on" : ""} onClick={() => applyPreset(p.id)}>
                  {p.label}
                </button>
              ))}
            </div>
          </div>

      <p className="muted small" style={{ marginBottom: 8 }}>
        Drag any pin handle to place it on the 10 px grid. When placed as a block, <b>{d.cell.name}</b> will use this symbol.
      </p>

      <div className="sym-canvas-wrap">
        <svg
          ref={svgRef}
          viewBox={`${-viewHalf} ${-viewHalf} ${viewHalf * 2} ${viewHalf * 2}`}
          className="sym-svg"
          onPointerMove={(e) => {
            if (!dragPin) return;
            const pt = toLocal(e.clientX, e.clientY);
            setSym((prev) => ({
              ...prev,
              pins: prev.pins.some((p) => p.name === dragPin)
                ? prev.pins.map((p) => (p.name === dragPin ? { ...p, x: pt.x, y: pt.y } : p))
                : [...prev.pins, { name: dragPin, x: pt.x, y: pt.y }],
            }));
          }}
          onPointerUp={() => setDragPin(null)}
          onPointerLeave={() => setDragPin(null)}
        >
          {/* 10 px grid dots */}
          {Array.from({ length: 21 }, (_, ix) =>
            Array.from({ length: 21 }, (_, iy) => (
              <circle key={`${ix}-${iy}`} cx={(ix - 10) * 10} cy={(iy - 10) * 10} r={0.9} fill="var(--grid)" />
            )),
          )}
          {/* Pin leads */}
          {layout.pins.map((p) => {
            const bx = Math.max(-sym.halfW, Math.min(sym.halfW, p.x));
            const by = Math.max(-sym.halfH, Math.min(sym.halfH, p.y));
            return <line key={`lead-${p.name}`} x1={p.x} y1={p.y} x2={bx} y2={by} stroke="var(--ink)" strokeWidth={1.6} />;
          })}
          {/* Symbol shapes */}
          {sym.shapes.map((s, i) => {
            if (s.type === "rect") return <rect key={i} x={s.x} y={s.y} width={s.w} height={s.h} rx={4} fill="var(--sheet)" stroke="var(--ink)" strokeWidth={1.6} />;
            if (s.type === "polygon") return <polygon key={i} points={s.points.map(([x, y]) => `${x},${y}`).join(" ")} fill="var(--sheet)" stroke="var(--ink)" strokeWidth={1.6} />;
            if (s.type === "circle") return <circle key={i} cx={s.cx} cy={s.cy} r={s.r} fill="var(--sheet)" stroke="var(--ink)" strokeWidth={1.6} />;
            if (s.type === "line") return <line key={i} x1={s.x1} y1={s.y1} x2={s.x2} y2={s.y2} stroke="var(--ink)" strokeWidth={1.6} />;
            if (s.type === "text") return <text key={i} x={s.x} y={s.y} textAnchor="middle" dominantBaseline="central" fontSize={10} fontWeight={600} fill="var(--ink)">{s.text}</text>;
            return null;
          })}
          {/* Draggable pins */}
          {layout.pins.map((p) => (
            <g
              key={p.name}
              style={{ cursor: "grab" }}
              onPointerDown={(e) => {
                e.stopPropagation();
                (e.currentTarget as unknown as Element).setPointerCapture?.(e.pointerId);
                setDragPin(p.name);
              }}
            >
              <circle cx={p.x} cy={p.y} r={4.5} fill="var(--pin)" stroke="var(--sheet)" strokeWidth={1.2} />
              <text
                x={p.x + (p.x < 0 ? -7 : p.x > 0 ? 7 : 0)}
                y={p.y + (p.x === 0 ? (p.y < 0 ? -8 : 10) : 0)}
                textAnchor={p.x < 0 ? "end" : p.x > 0 ? "start" : "middle"}
                dominantBaseline="central"
                fontSize={8.5}
                fill="var(--ink)"
              >
                {p.name}
              </text>
            </g>
          ))}
        </svg>
      </div>

      {ports.length === 0 && (
        <p className="muted small" style={{ marginTop: 8 }}>
          This schematic has no pins yet. Place Input, Output, Inout, Power, or Ground pins first so they appear on the symbol.
        </p>
      )}

      <div className="dialog-foot">
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
        <button
          className="primary"
          onClick={() => {
            actions.setCellSymbol(sym);
            actions.setCellViews(views);
            useApp.setState({ modal: null });
          }}
        >
          Save symbol
        </button>
      </div>
        </>
      )}
    </div>
  );
}
