// The schematic as a picture: an SVG file to keep or put in a document, and a page to print
// or save as PDF. Pure: the SVG comes from core's `renderSchematicSvg`, and the print page is
// plain HTML text, so the unit tests read both without a browser.

import { renderSchematicSvg, type Theme } from "../../../core/agent-svg.ts";
import type { Env } from "../../../core/model/symbols.ts";
import type { Cell } from "../../../core/model/types.ts";

/** The SVG file of a schematic: the drawing in the light (or print) colours, with an XML declaration. */
export function schematicSvgFile(cell: Cell, env: Env, theme: Theme = "light"): string {
  return `<?xml version="1.0" encoding="UTF-8"?>\n${renderSchematicSvg(cell, env, { theme, netNames: false })}\n`;
}

const escHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * A page that prints one schematic: black on white, fitted to an A4 landscape sheet (the
 * browser's print dialog can change the paper and save a PDF), with the cell, PDK and date.
 */
export function schematicPrintHtml(cell: Cell, env: Env, date = new Date()): string {
  const svg = renderSchematicSvg(cell, env, { theme: "print", caption: false });
  const title = `${cell.name} schematic`;
  const day = date.toISOString().slice(0, 10);
  return `<!doctype html>
<html><head><meta charset="utf-8"><title>${escHtml(title)}</title>
<style>
@page { size: A4 landscape; margin: 10mm; }
html, body { margin: 0; background: #fff; color: #000; font-family: Inter, ui-sans-serif, system-ui, sans-serif; }
.sheet { display: flex; flex-direction: column; height: 100vh; box-sizing: border-box; padding: 4mm; }
.drawing { flex: 1; min-height: 0; display: flex; align-items: center; justify-content: center; }
.drawing svg { width: 100%; height: 100%; max-height: 100%; }
.titleblock { display: flex; gap: 8mm; border-top: 0.3mm solid #000; padding-top: 2mm; font-size: 9pt; }
.titleblock b { font-weight: 600; }
</style></head>
<body><div class="sheet">
<div class="drawing">${svg.replace(/ width="[^"]*" height="[^"]*"/, ' preserveAspectRatio="xMidYMid meet"')}</div>
<div class="titleblock"><span><b>${escHtml(cell.name)}</b></span><span>${escHtml(env.pdk.manifest.name)}</span><span>${day}</span><span>Latchworks</span></div>
</div></body></html>
`;
}
