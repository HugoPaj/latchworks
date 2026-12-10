// Interactive Custom Symbol Editor for hierarchical block cells.
// Lets designers choose a preset (Rectangle, Op-Amp, Buffer, Inverter, MUX, Circle) or a pin
// arrangement, move a pin to another side, drag pins onto any 10 px grid point, and customize
// symbol dimensions. The pins always follow the cell's ports (`cellPorts`: its schematic pins,
// else its layout pins, Verilog module or .subckt); positions of ports the cell no longer has
// can be removed in one click and are dropped on save. A cell's other views (Verilog, SPICE,
// extracted) are edited in the view editor (ui/CellViewEditor.tsx).

import { useRef, useState } from "react";
import { arrangeSymbol, blockLayout, buildSymbolPreset, cellPorts, describePortSync, movePinToSide, pinSideOf, PIN_ARRANGEMENTS, pruneStalePins, symbolPortSync, type PinArrangement, type PinSide } from "../../../core/model/symbols.ts";
import { snap, type Cell, type CustomSymbol, type SymbolPreset } from "../../../core/model/types.ts";
import { actions, derived, useApp } from "../store.ts";
import { Icon } from "./Icon.tsx";
import "./cell-views.css";

const PRESETS: { id: SymbolPreset; label: string }[] = [
  { id: "rect", label: "Rectangle" },
  { id: "opamp", label: "Op-Amp" },
  { id: "buffer", label: "Buffer" },
  { id: "inverter", label: "Inverter" },
  { id: "mux", label: "MUX" },
  { id: "circle", label: "Circle / RF" },
];

const SIDES: { id: PinSide; label: string }[] = [
  { id: "left", label: "Left" },
  { id: "right", label: "Right" },
  { id: "top", label: "Top" },
  { id: "bottom", label: "Bottom" },
];

export function SymbolEditorBody() {
  useApp((s) => s.project);
  const d = derived();
  if (!d) return null;
  return <SymbolEditorFor key={d.cell.id} cell={d.cell} />;
}

function SymbolEditorFor({ cell }: { cell: Cell }) {
  const ports = cellPorts(cell);
  const [sym, setSym] = useState<CustomSymbol>(() => (cell.symbol ? structuredClone(cell.symbol) : buildSymbolPreset("rect", ports)));
  const [arrangement, setArrangement] = useState<PinArrangement | null>(null);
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
    setArrangement(null);
    setSym(buildSymbolPreset(preset, ports));
  };
  const applyArrangement = (a: PinArrangement) => {
    setArrangement(a);
    setSym(arrangeSymbol(ports, a));
  };

  const layout = blockLayout({ ...cell, symbol: sym }, ports);
  const sync = symbolPortSync(cell, sym);
  const sideOf = (name: string) => {
    const p = layout.pins.find((x) => x.name === name);
    return p ? pinSideOf(p, sym.halfW, sym.halfH) : "left";
  };

  return (
    <div className="sym-editor">
      <div className="row-between" style={{ gap: 8, flexWrap: "wrap", marginBottom: 10 }}>
        <div className="seg" role="group" aria-label="Symbol preset">
          {PRESETS.map((p) => (
            <button key={p.id} className={!arrangement && sym.preset === p.id ? "on" : ""} onClick={() => applyPreset(p.id)}>
              {p.label}
            </button>
          ))}
        </div>
        <button
          className="ghost small"
          onClick={() => {
            actions.setCellSymbol(undefined);
            useApp.setState({ modal: null });
          }}
        >
          Use auto box
        </button>
      </div>
      <div className="seg" role="group" aria-label="Pin arrangement" style={{ marginBottom: 10 }}>
        {PIN_ARRANGEMENTS.map((a) => (
          <button key={a.id} className={arrangement === a.id ? "on" : ""} title={a.hint} data-arrangement={a.id} onClick={() => applyArrangement(a.id)}>
            {a.label}
          </button>
        ))}
      </div>

      <div className="sym-canvas-wrap" title={`Drag a pin handle to place it on the 10 px grid. When placed as a block, ${cell.name} uses this symbol.`}>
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
                setArrangement(null);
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

      {ports.length > 0 && (
        <div className="sym-pin-sides" role="group" aria-label="Pin sides">
          {ports.map((p) => (
            <label key={p.name} className="sym-pin-side" title={`Move ${p.name} to another side`}>
              <span>{p.name}</span>
              <select value={sideOf(p.name)} data-pin-side={p.name} onChange={(e) => (setArrangement(null), setSym(movePinToSide(sym, ports, p.name, e.target.value as PinSide)))}>
                {SIDES.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
              </select>
            </label>
          ))}
        </div>
      )}

      <p className={`sym-sync${sync.stale.length ? " warn" : ""}`} data-symbol-sync={sync.source}>
        <Icon name={sync.stale.length || !sync.ports ? "help" : "check"} size={13} />
        <span>{describePortSync(sync)}</span>
        {sync.stale.length > 0 && (
          <button className="link small" data-prune-pins onClick={() => setSym(pruneStalePins(sym, ports))}>
            Remove {sync.stale.length === 1 ? "it" : "them"}
          </button>
        )}
      </p>

      <div className="dialog-foot">
        <button className="ghost" onClick={() => useApp.setState({ modal: null })}>Cancel</button>
        <button
          className="primary"
          onClick={() => {
            actions.setCellSymbol(pruneStalePins(sym, ports));
            useApp.setState({ modal: null });
          }}
        >
          Save symbol
        </button>
      </div>
    </div>
  );
}
