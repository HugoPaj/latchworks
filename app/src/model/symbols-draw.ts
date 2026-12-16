// Canvas drawing of every kind of part. The geometry it draws (pins, boxes, label places)
// is the pure core/model/symbols.ts, shared with the CLI, the MCP server and the tests.

import { eng } from "../../../core/format.ts";
import { BLOCK_HALF_W, blockLayout, extSubcktLayout, hasRole, pinLeadEnd, pinSideOf, sideLabels, SPARAM_PIN_X, sparamLayout, supplyNetName, toWorld, verilogLayout, type Env, type LabelSpots } from "../../../core/model/symbols.ts";
import type { Part, SymbolShape } from "../../../core/model/types.ts";
import { deviceSymbol } from "../../../core/model/pdk-symbol.ts";
import { VIEW_KIND_TAG } from "../../../core/model/cell-views.ts";
import { effectiveBlockView, type ViewConfig } from "../../../core/model/view-config.ts";

export interface Colors {
  ink: string;
  dim: string;
  accent: string;
  pin: string;
  bg: string;
  good: string;
  /** Colour of wires; part leads use it too, so a connection reads as one line. */
  wire?: string;
}

type C2D = CanvasRenderingContext2D;

const line = (c: C2D, ...pts: number[]) => {
  c.beginPath();
  c.moveTo(pts[0], pts[1]);
  for (let i = 2; i < pts.length; i += 2) c.lineTo(pts[i], pts[i + 1]);
  c.stroke();
};

/** A custom block symbol's or a package symbol's vector shapes, bodies filled with the sheet colour. */
function drawShapes(c: C2D, shapes: SymbolShape[], bg: string, ink: string) {
  for (const s of shapes) {
    c.beginPath();
    if (s.type === "rect") {
      c.roundRect(s.x, s.y, s.w, s.h, 4);
      c.fillStyle = bg;
      c.fill();
      c.stroke();
    } else if (s.type === "polygon" && s.points.length >= 2) {
      c.moveTo(s.points[0][0], s.points[0][1]);
      for (let i = 1; i < s.points.length; i++) c.lineTo(s.points[i][0], s.points[i][1]);
      c.closePath();
      c.fillStyle = bg;
      c.fill();
      c.stroke();
    } else if (s.type === "circle") {
      c.arc(s.cx, s.cy, s.r, 0, Math.PI * 2);
      c.fillStyle = bg;
      c.fill();
      c.stroke();
    } else if (s.type === "line") {
      c.moveTo(s.x1, s.y1);
      c.lineTo(s.x2, s.y2);
      c.stroke();
    } else if (s.type === "text") {
      c.fillStyle = ink;
      c.font = "600 10px Inter, system-ui, sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(s.text, s.x, s.y);
    }
  }
}

/** Sheet colour, painted behind text so wires never strike through it. */
let halo = "";

function text(c: C2D, part: Part, lx: number, ly: number, s: string, color: string, size = 10, weight = "500", mode: "auto" | "center" | "inward" = "auto") {
  const p = toWorld(part, lx, ly);
  c.fillStyle = color;
  c.font = `${weight} ${size}px Inter, system-ui, sans-serif`;
  const dx = p.x - part.x;
  const outward = dx > 0 ? "left" : "right";
  c.textAlign = mode === "center" || Math.abs(dx) < 4 ? "center" : mode === "inward" ? (dx > 0 ? "right" : "left") : outward;
  c.textBaseline = "middle";
  if (halo) {
    c.strokeStyle = halo;
    c.lineWidth = 3.5;
    c.lineJoin = "round";
    c.strokeText(s, p.x, p.y);
  }
  c.fillText(s, p.x, p.y);
}

/**
 * `labels` moves the name and size of a part away from where they are written by default;
 * the canvas passes it when a neighbour or a wire is in the way.
 * `nameAbove` draws a pin as its name alone, above the wire, like a wire name; the canvas
 * asks for that when a wire runs through the place where the flag and name would be.
 */
/** The environment a schematic is drawn in: with the open testbench's view configuration, block badges show the configured view. */
export type DrawEnv = Env & { viewConfig?: ViewConfig };

/** A small filled tag centred on a point ("RTL", "PEX", "SPICE"), upright. */
function badge(c: C2D, at: { x: number; y: number }, label: string, col: Colors) {
  c.font = "700 7.5px Inter, system-ui, sans-serif";
  const w = Math.ceil(c.measureText(label).width) + 8;
  const h = 11;
  c.beginPath();
  c.roundRect(at.x - w / 2, at.y - h / 2, w, h, 3);
  c.fillStyle = col.accent;
  c.fill();
  c.fillStyle = col.bg;
  c.textAlign = "center";
  c.textBaseline = "middle";
  c.fillText(label, at.x, at.y + 0.5);
}

export function drawPart(c: C2D, part: Part, env: Env, col: Colors, ink = col.ink, nameAbove = false, labels?: LabelSpots) {
  c.save();
  c.translate(part.x, part.y);
  c.rotate((part.rot * Math.PI) / 2);
  if (part.flip) c.scale(-1, 1);
  c.strokeStyle = ink;
  c.fillStyle = ink;
  c.lineWidth = 1.6;
  c.lineCap = "round";
  c.lineJoin = "round";

  // Leads take the wire colour (unless the part is highlighted); bodies are filled with
  // the sheet colour so a wire passing behind a symbol does not show through it.
  const lead = ink === col.ink ? col.wire ?? ink : ink;
  const leads = (...pts: number[]) => {
    c.strokeStyle = lead;
    c.lineWidth = 1.6;
    line(c, ...pts);
    c.strokeStyle = ink;
  };
  halo = col.bg;

  const body = () => {
    c.fillStyle = col.bg;
    c.fill();
    c.stroke();
    c.fillStyle = ink;
  };
  // Two-terminal bodies, shared by PDK devices and ideal parts. All sit between y = -16 and 16.
  const resistor = () => {
    leads(0, -30, 0, -16);
    leads(0, 16, 0, 30);
    line(c, 0, -16, 6, -13.3, -6, -8, 6, -2.7, -6, 2.7, 6, 8, -6, 13.3, 0, 16);
  };
  const capacitor = () => {
    leads(0, -30, 0, -3);
    leads(0, 3, 0, 30);
    c.lineWidth = 2;
    line(c, -10, -3, 10, -3);
    line(c, -10, 3, 10, 3);
    c.lineWidth = 1.6;
  };
  // The well or substrate under a resistor or capacitor: a bar beside it with its own lead.
  const under = () => {
    leads(20, 0, 13, 0);
    c.lineWidth = 1.3;
    line(c, 13, -9, 13, 9);
    c.lineWidth = 1.6;
  };
  const arrowHead = (x: number, y: number, dx: number, dy: number, size = 6) => {
    // Tip at (x, y), pointing along (dx, dy).
    const n = Math.hypot(dx, dy) || 1;
    const ux = dx / n;
    const uy = dy / n;
    c.beginPath();
    c.moveTo(x, y);
    c.lineTo(x - ux * size - uy * size * 0.5, y - uy * size + ux * size * 0.5);
    c.lineTo(x - ux * size + uy * size * 0.5, y - uy * size - ux * size * 0.5);
    c.closePath();
    c.fill();
  };
  const dev = part.kind === "device" ? env.pdk.devices.find((d) => d.id === part.device) : undefined;
  const kind = dev?.kind ?? "nmos";

  switch (part.kind) {
    case "device": {
      // The package's own symbol (core/model/pdk-symbol.ts), when the device names one.
      const sym = deviceSymbol(env.pdk, dev);
      if (sym) {
        drawShapes(c, sym.shapes, col.bg, ink);
        break;
      }
      if (kind === "resistor" || kind === "capacitor") {
        if (kind === "resistor") resistor();
        else capacitor();
        if (hasRole(dev, "substrate")) under();
        if (kind === "capacitor" && hasRole(dev, "bulk")) {
          // A varactor: the tuning terminal on the left, and the arrow through the plates.
          leads(-20, 0, -12, 0);
          c.lineWidth = 1.2;
          line(c, -10, 10, 10, -10);
          arrowHead(10, -10, 1, -1, 5);
          c.lineWidth = 1.6;
        }
        break;
      }
      if (kind === "inductor") {
        // The ideal inductor's coil, with the substrate under it as a third terminal.
        leads(0, -30, 0, -16);
        leads(0, 16, 0, 30);
        c.beginPath();
        for (let i = 0; i < 4; i++) c.arc(0, -12 + i * 8, 4, -Math.PI / 2, Math.PI / 2);
        c.stroke();
        if (hasRole(dev, "substrate")) under();
        // A centre-tapped coil: the tap off the middle, on the left.
        if (hasRole(dev, "centretap")) leads(-20, 0, 0, 0);
        break;
      }
      if (kind === "diode") {
        // Anode on top, so the arrow points down to the cathode bar.
        leads(0, -30, 0, -6);
        leads(0, 6, 0, 30);
        c.beginPath();
        c.moveTo(-7, -6);
        c.lineTo(7, -6);
        c.lineTo(0, 6);
        c.closePath();
        body();
        line(c, -7, 6, 7, 6);
        // A third terminal (ESD diodes: the other rail, through the well diode).
        if (hasRole(dev, "substrate")) under();
        break;
      }
      if (kind === "npn" || kind === "pnp") {
        const npn = kind === "npn";
        leads(-30, 0, -8, 0);
        leads(0, -16, 0, -30);
        leads(0, 16, 0, 30);
        c.lineWidth = 2.2;
        line(c, -8, -11, -8, 11);
        c.lineWidth = 1.6;
        line(c, -8, -5, 0, -16);
        line(c, -8, 5, 0, 16);
        // The arrow is on the emitter: leaving the base for an NPN (emitter at the bottom),
        // entering it for a PNP (emitter on top).
        if (npn) arrowHead(0, 16, 8, 11);
        else arrowHead(-5.5, -8.4, -8, 11);
        if (hasRole(dev, "substrate")) {
          leads(20, 0, 11, 0);
          c.lineWidth = 1.3;
          line(c, 11, -5, 11, 5);
          c.lineWidth = 1.6;
        }
        break;
      }
      const p = kind === "pmos";
      leads(-30, 0, p ? -19 : -13, 0);
      leads(0, -18, 0, -30);
      leads(0, 18, 0, 30);
      leads(12, 0, 20, 0);
      if (p) {
        c.beginPath();
        c.arc(-16, 0, 3, 0, Math.PI * 2);
        c.fillStyle = col.bg;
        c.fill();
        c.stroke();
        c.fillStyle = ink;
      }
      c.lineWidth = 2.2;
      line(c, -12, -11, -12, 11);
      line(c, -6, -14, -6, 14);
      c.lineWidth = 1.6;
      line(c, -6, -10, 0, -10, 0, -18);
      line(c, -6, 10, 0, 10, 0, 18);
      line(c, -6, 0, 12, 0);
      // Bulk arrow: towards the channel for NMOS, away from it for PMOS.
      c.beginPath();
      if (p) {
        c.moveTo(10, 0);
        c.lineTo(3, -4);
        c.lineTo(3, 4);
      } else {
        c.moveTo(-5, 0);
        c.lineTo(2, -4);
        c.lineTo(2, 4);
      }
      c.closePath();
      c.fill();
      break;
    }
    case "vsource": {
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      c.fillStyle = col.bg;
      c.fill();
      c.stroke();
      c.lineWidth = 1.3;
      if (part.wave?.type === "pulse") {
        line(c, -8, 4, -4, 4, -4, -4, 2, -4, 2, 4, 8, 4);
      } else if (part.wave?.type === "sine") {
        c.beginPath();
        c.moveTo(-8, 0);
        c.bezierCurveTo(-5, -9, -3, -9, 0, 0);
        c.bezierCurveTo(3, 9, 5, 9, 8, 0);
        c.stroke();
      } else if (part.wave?.type === "pwl") {
        line(c, -8, 5, -4, -4, 0, 1, 4, -5, 8, 3);
      } else {
        line(c, -3, -6, 3, -6);
        line(c, 0, -9, 0, -3);
        line(c, -3, 7, 3, 7);
      }
      break;
    }
    case "isource": {
      // The arrow shows the way the current flows through the source: in at plus, out at minus.
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      body();
      c.lineWidth = 1.3;
      line(c, 0, -8, 0, 4);
      arrowHead(0, 9, 0, 1, 6);
      break;
    }
    case "res":
      resistor();
      break;
    case "cap":
      capacitor();
      break;
    case "ind": {
      leads(0, -30, 0, -16);
      leads(0, 16, 0, 30);
      c.beginPath();
      for (let i = 0; i < 4; i++) c.arc(0, -12 + i * 8, 4, -Math.PI / 2, Math.PI / 2);
      c.stroke();
      break;
    }
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs": {
      leads(-30, -10, -16, -10);
      leads(-30, 10, -16, 10);
      leads(16, -10, 30, -10);
      leads(16, 10, 30, 10);
      // Control leads dashed to diamond, diamond body on output side.
      c.beginPath();
      c.moveTo(0, -17);
      c.lineTo(17, 0);
      c.lineTo(0, 17);
      c.lineTo(-17, 0);
      c.closePath();
      body();
      c.lineWidth = 1.3;
      if (part.kind === "vcvs" || part.kind === "ccvs") {
        // Voltage output: + and -
        line(c, -2.5, -6, 2.5, -6);
        line(c, 0, -8.5, 0, -3.5);
        line(c, -2.5, 6.5, 2.5, 6.5);
      } else {
        // Current output: arrow
        line(c, 0, -7, 0, 4);
        arrowHead(0, 8, 0, 1, 5);
      }
      // Control sense markers on left
      if (part.kind === "ccvs" || part.kind === "cccs") {
        line(c, -23, -10, -23, 10);
        arrowHead(-23, 3, 0, 1, 4.5);
      }
      break;
    }
    case "bsource": {
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      body();
      c.font = "700 12px Inter, system-ui, sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText("B", 0, 0.5);
      break;
    }
    case "vswitch": {
      leads(-30, -10, -10, -10);
      leads(-30, 10, -10, 10);
      leads(20, -30, 20, -10);
      leads(20, 10, 20, 30);
      c.beginPath();
      c.roundRect(-12, -16, 40, 32, 4);
      body();
      // Switch contact arm
      c.beginPath();
      c.arc(20, -10, 2, 0, Math.PI * 2);
      c.arc(20, 10, 2, 0, Math.PI * 2);
      c.fill();
      line(c, 20, 10, 11, -8);
      c.setLineDash([2, 2]);
      line(c, -8, 0, 14, 0);
      c.setLineDash([]);
      break;
    }
    case "iprobe": {
      leads(-30, 0, -14, 0);
      leads(14, 0, 30, 0);
      c.beginPath();
      c.roundRect(-14, -9, 28, 18, 4);
      body();
      c.lineWidth = 1.4;
      line(c, -8, 0, 5, 0);
      arrowHead(9, 0, 1, 0, 5.5);
      break;
    }
    case "port": {
      leads(0, -30, 0, -14);
      leads(0, 14, 0, 30);
      c.beginPath();
      c.arc(0, 0, 14, 0, Math.PI * 2);
      body();
      c.font = "700 10px Inter, system-ui, sans-serif";
      c.textAlign = "center";
      c.textBaseline = "middle";
      c.fillText(`P${part.portNum ?? 1}`, 0, 0.5);
      break;
    }
    case "opamp": {
      leads(-30, -10, -18, -10);
      leads(-30, 10, -18, 10);
      leads(20, 0, 30, 0);
      c.beginPath();
      c.moveTo(-18, -20);
      c.lineTo(20, 0);
      c.lineTo(-18, 20);
      c.closePath();
      body();
      c.lineWidth = 1.3;
      line(c, -14, -10, -8, -10);
      line(c, -11, -13, -11, -7);
      line(c, -14, 10, -8, 10);
      break;
    }
    case "tline": {
      leads(-30, -10, -16, -10);
      leads(-30, 10, -16, 10);
      leads(16, -10, 30, -10);
      leads(16, 10, 30, 10);
      c.beginPath();
      c.roundRect(-16, -14, 32, 28, 6);
      body();
      line(c, -16, -6, 16, -6);
      line(c, -16, 6, 16, 6);
      break;
    }
    case "balun": {
      leads(-30, -10, -12, -10);
      leads(-30, 10, -12, 10);
      leads(12, -10, 30, -10);
      leads(12, 10, 30, 10);
      c.beginPath();
      c.roundRect(-16, -16, 32, 32, 4);
      body();
      for (let i = 0; i < 3; i++) {
        c.beginPath();
        c.arc(-10, -6.5 + i * 6.5, 3.2, -Math.PI / 2, Math.PI / 2);
        c.stroke();
        c.beginPath();
        c.arc(10, -6.5 + i * 6.5, 3.2, Math.PI / 2, -Math.PI / 2);
        c.stroke();
      }
      line(c, -2, -11, -2, 11);
      line(c, 2, -11, 2, 11);
      break;
    }
    case "sparam": {
      // An RF block: ports on the left and right, each with a small ground-referenced port mark.
      const { pins, halfH } = sparamLayout(part);
      const bx = SPARAM_PIN_X - 14;
      for (const p of pins) leads(p.x, p.y, p.x < 0 ? -bx : bx, p.y);
      c.beginPath();
      c.roundRect(-bx, -halfH, bx * 2, halfH * 2, 5);
      body();
      c.lineWidth = 1.2;
      // Smith-like glyph: a circle with its real axis.
      c.beginPath();
      c.arc(0, 0, Math.min(9, halfH - 6), 0, Math.PI * 2);
      c.stroke();
      line(c, -Math.min(9, halfH - 6), 0, Math.min(9, halfH - 6), 0);
      c.lineWidth = 1.6;
      break;
    }
    case "mutual": {
      // Two coils facing each other with the coupling bars between: no electrical pins.
      c.lineWidth = 1.4;
      for (const [x, dir] of [[-14, 1], [14, -1]] as const) {
        for (let i = 0; i < 3; i++) {
          c.beginPath();
          c.arc(x, -8 + i * 8, 4, -Math.PI / 2, Math.PI / 2, dir < 0);
          c.stroke();
        }
      }
      line(c, -3, -13, -3, 13);
      line(c, 3, -13, 3, 13);
      // Dot convention: the dotted ends are the top of each coil.
      c.beginPath();
      c.arc(-20, -12, 1.8, 0, Math.PI * 2);
      c.arc(20, -12, 1.8, 0, Math.PI * 2);
      c.fill();
      c.lineWidth = 1.6;
      break;
    }
    case "verilog": {
      const { pins, h } = verilogLayout(part.verilog);
      for (const p of pins) leads(p.x, p.y, p.x < 0 ? -BLOCK_HALF_W : BLOCK_HALF_W, p.y);
      c.beginPath();
      c.roundRect(-BLOCK_HALF_W, -h / 2, BLOCK_HALF_W * 2, h, 6);
      body();
      break;
    }
    case "gnd":
      leads(0, 0, 0, 10);
      line(c, -11, 10, 11, 10);
      line(c, -7, 14, 7, 14);
      line(c, -3, 18, 3, 18);
      break;
    case "vdd":
      leads(0, 0, 0, -12);
      c.lineWidth = 2.2;
      line(c, -10, -12, 10, -12);
      break;
    case "pin": {
      // A small solid flag whose point (input) or back (output) sits on the connection,
      // with the name written beside it, as in Virtuoso and xschem.
      if (nameAbove && part.dir !== "power" && part.dir !== "ground") break;
      c.beginPath();
      if (part.dir === "out") {
        c.moveTo(0, -4);
        c.lineTo(8, -4);
        c.lineTo(12, 0);
        c.lineTo(8, 4);
        c.lineTo(0, 4);
      } else if (part.dir === "inout") {
        c.moveTo(0, 0);
        c.lineTo(6, -5);
        c.lineTo(14, 0);
        c.lineTo(6, 5);
      } else if (part.dir === "power") {
        c.moveTo(0, 0);
        c.lineTo(0, -10);
        c.moveTo(-7, -10);
        c.lineTo(7, -10);
        c.lineWidth = 1.6;
        c.stroke();
        break;
      } else if (part.dir === "ground") {
        c.moveTo(0, 0);
        c.lineTo(0, 8);
        c.moveTo(-7, 8);
        c.lineTo(7, 8);
        c.moveTo(-4, 12);
        c.lineTo(4, 12);
        c.lineWidth = 1.4;
        c.stroke();
        break;
      } else {
        c.moveTo(-12, -4);
        c.lineTo(-4, -4);
        c.lineTo(0, 0);
        c.lineTo(-4, 4);
        c.lineTo(-12, 4);
      }
      c.closePath();
      c.lineWidth = 1;
      c.fill();
      c.stroke();
      break;
    }
    case "label":
      // A wire name is only text sitting on the wire, as in Virtuoso.
      break;
    case "noconn":
      c.beginPath();
      c.moveTo(-5, -5);
      c.lineTo(5, 5);
      c.moveTo(-5, 5);
      c.lineTo(5, -5);
      c.lineWidth = 1.5;
      c.stroke();
      break;
    case "extsubckt": {
      const { pins, h } = extSubcktLayout(part, env);
      for (const p of pins) leads(p.x, p.y, p.x < 0 ? -BLOCK_HALF_W : BLOCK_HALF_W, p.y);
      c.beginPath();
      c.roundRect(-BLOCK_HALF_W, -h / 2, BLOCK_HALF_W * 2, h, 4);
      c.fillStyle = col.bg;
      c.fill();
      c.setLineDash([4, 2]);
      c.stroke();
      c.setLineDash([]);
      break;
    }
    case "block": {
      const cell = env.project.cells.find((x) => x.id === part.cell);
      const { pins, halfW, halfH, shapes } = blockLayout(cell);
      // Draw leads from each pin toward the symbol body edge.
      for (const p of pins) {
        const end = pinLeadEnd(p, halfW, halfH, shapes);
        leads(p.x, p.y, end.x, end.y);
      }
      if (shapes && shapes.length) {
        drawShapes(c, shapes, col.bg, ink);
      } else {
        c.beginPath();
        c.roundRect(-halfW, -halfH, halfW * 2, halfH * 2, 6);
        c.fillStyle = col.bg;
        c.fill();
        c.stroke();
      }
      break;
    }
  }
  c.restore();

  // Text is drawn upright, whatever the rotation.
  switch (part.kind) {
    case "device":
    case "vsource":
    case "isource":
    case "res":
    case "cap":
    case "ind":
    case "bsource":
    case "port": {
      const side = sideLabels(part, env)!;
      const at = labels ?? side.at;
      text(c, part, at.name[0], at.name[1], side.name, ink, 10, "500");
      if (side.sub) text(c, part, at.sub[0], at.sub[1], side.sub, col.dim, 9);
      break;
    }
    case "vcvs":
    case "vccs":
    case "ccvs":
    case "cccs": {
      const u = part.kind === "vccs" ? "S" : part.kind === "ccvs" ? "Ω" : "";
      text(c, part, 0, -24, part.name, ink, 10, "500", "center");
      text(c, part, 0, 24, `${part.kind.toUpperCase()} ${eng(part.gain ?? 1, u)}`, col.dim, 9, "500", "center");
      break;
    }
    case "vswitch":
      text(c, part, 0, -24, part.name, ink, 10, "500", "center");
      text(c, part, 0, 24, `Vt=${eng(part.vt ?? 0.9, "V")}`, col.dim, 9, "500", "center");
      break;
    case "iprobe":
      text(c, part, 0, -17, part.name, ink, 10, "500", "center");
      text(c, part, 0, 17, "loop probe", col.dim, 8.5, "500", "center");
      break;
    case "opamp":
      text(c, part, 0, -26, part.name, ink, 10, "500", "center");
      text(c, part, 0, 26, `GBW ${eng(part.gbw ?? 100e6, "Hz")}`, col.dim, 9, "500", "center");
      break;
    case "tline":
      text(c, part, 0, -22, part.name, ink, 10, "500", "center");
      text(c, part, 0, 22, `${part.z0 ?? 50} Ω · ${eng(part.td ?? 1e-9, "s")}`, col.dim, 9, "500", "center");
      break;
    case "balun":
      text(c, part, 0, -23, part.name, ink, 10, "500", "center");
      text(c, part, 0, 23, `1:${part.ratio ?? 1}`, col.dim, 9, "500", "center");
      break;
    case "sparam": {
      const { pins, halfH } = sparamLayout(part);
      const label = part.touchstoneName ?? (part.touchstone ? `S-param (${pins.length}-port)` : "no Touchstone file");
      text(c, part, 0, -halfH - 9, `${part.name}  ${label}`, ink, 10, "500", "center");
      for (const p of pins) text(c, part, p.x < 0 ? -SPARAM_PIN_X + 17 : SPARAM_PIN_X - 17, p.y, p.name, col.dim, 8.5, "500", "inward");
      if (part.offChip) text(c, part, 0, halfH + 9, "off-chip", col.dim, 8.5, "500", "center");
      break;
    }
    case "mutual":
      text(c, part, 0, -24, part.name, ink, 10, "500", "center");
      text(c, part, 0, 24, `K = ${part.k ?? 0.7} (${part.l1 || "?"}, ${part.l2 || "?"})`, col.dim, 9, "500", "center");
      break;
    case "verilog": {
      const { pins, h, modName } = verilogLayout(part.verilog);
      text(c, part, 0, -h / 2 - 9, `${part.name}  ${modName} (RTL)`, ink, 10, "500");
      for (const p of pins) text(c, part, p.x < 0 ? -BLOCK_HALF_W + 5 : BLOCK_HALF_W - 5, p.y, p.name, col.dim, 9, "500", "inward");
      break;
    }
    case "vdd":
      text(c, part, 0, -21, supplyNetName(part.supply, env.pdk).toUpperCase(), ink, 10, "500");
      break;
    case "pin":
      if (part.dir === "power") text(c, part, 0, -18, part.name || "VDD", ink, 9.5, "600", "center");
      else if (part.dir === "ground") text(c, part, 0, 20, part.name || "VSS", ink, 9.5, "600", "center");
      else if (part.dir === "inout") text(c, part, 18, 0, part.name || "?", ink, 10, "500");
      else if (nameAbove) text(c, part, part.dir === "out" ? 10 : -10, -8, part.name || "?", ink, 10, "500", "center");
      else text(c, part, part.dir === "out" ? 17 : -17, 0, part.name || "?", ink, 10, "500");
      break;
    case "label":
      text(c, part, 0, -8, part.name || "?", ink === col.ink ? col.wire ?? col.accent : ink, 10, "500", "center");
      break;
    case "noconn":
      break;
    case "extsubckt": {
      const { pins, h, name } = extSubcktLayout(part, env);
      text(c, part, 0, -h / 2 - 9, `${part.name}  ${name} (.subckt)`, ink, 10, "500");
      for (const p of pins) text(c, part, p.x < 0 ? -BLOCK_HALF_W + 5 : BLOCK_HALF_W - 5, p.y, p.name, col.dim, 9, "500", "inward");
      break;
    }
    case "block": {
      const cell = env.project.cells.find((x) => x.id === part.cell);
      const { pins, halfW, halfH, custom, shapes } = blockLayout(cell);
      // A drawn symbol's title clears its top pins, whose leads run up through where it would be.
      const top = custom ? Math.min(-halfH, ...pins.map((p) => p.y)) : -halfH;
      text(c, part, 0, top - 9, `${part.name}  ${cell?.name ?? "missing block"}`, ink, 10, "500");
      // The view it is simulated with, when not its schematic (its own View, or the testbench's view configuration).
      const view = cell ? effectiveBlockView(part, cell, (env as DrawEnv).viewConfig) : null;
      if (view) badge(c, toWorld(part, halfW, -halfH), VIEW_KIND_TAG[view.kind], col);
      if (custom) {
        // Each pin's name just inside where its lead meets the outline.
        for (const p of pins) {
          const end = pinLeadEnd(p, halfW, halfH, shapes);
          const side = pinSideOf(p, halfW, halfH);
          if (side === "left" || side === "right") text(c, part, end.x + (side === "left" ? 4 : -4), end.y, p.name, col.dim, 8.5, "500", "inward");
          else text(c, part, end.x, end.y + (side === "top" ? 8 : -8), p.name, col.dim, 8.5, "500", "center");
        }
      } else {
        for (const p of pins) {
          if (Math.abs(p.y) > halfH) {
            text(c, part, p.x, p.y < 0 ? -halfH + 8 : halfH - 8, p.name, col.dim, 8.5, "500", "center");
          } else {
            text(c, part, p.x < 0 ? -halfW + 5 : halfW - 5, p.y, p.name, col.dim, 9, "500", "inward");
          }
        }
      }
      break;
    }
  }
}
