// MCP tools that produce files: the digital flow, the tapeout bundle, design export (SPICE, Xschem,
// CACE, GDS, OASIS, LEF, Liberty) and migrating a project to another PDK.

import { writeFileSync } from "node:fs";
import { runDigitalFlow, runTapeoutPrecheck, SHUTTLE_TEMPLATES } from "../core/digital-flow.ts";
import { exportGds, exportOasis, generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty } from "../core/macro-char.ts";
import { buildNetlist } from "../core/netlist.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { buildTapeoutBundle, cellPinDirections, sha256Hex, unpackZip } from "../core/tapeout.ts";
import { toCircuit } from "../core/model/circuit.ts";
import { caceTemplateName, toCaceYaml } from "../app/src/model/specs.ts";
import { cellPerTestbench } from "../app/src/model/testbenches.ts";
import { exportXschem } from "../core/model/xschem.ts";
import { defaultShuttleForPdk, safeExportPath } from "./cli.ts";
import { type ToolDef, defTool, ToolError, pdkOf, num, target, cellArg, runtimeOf, outDirOf, resolveOutDir } from "./mcp-core.ts";
import { layoutPorts } from "./mcp-tools-layout.ts";

export const exportTools: ToolDef[] = [
  defTool("run_digital_flow", (server, a) => {
    const project = server.store.read();
    const pdk = pdkOf(project.pdk.id);
    const shuttle = SHUTTLE_TEMPLATES.find((s) => s.id === a.shuttle) ?? SHUTTLE_TEMPLATES.find((s) => s.id === defaultShuttleForPdk(pdk)) ?? SHUTTLE_TEMPLATES[0];
    let verilog = a.verilog as string | undefined;
    if (!verilog && a.cell) verilog = cellArg(project, a.cell).parts.find((p) => p.kind === "verilog")?.verilog;
    verilog ??= shuttle.exampleVerilog;
    const res = runDigitalFlow(verilog, pdk, { template: shuttle, ...(a.clockHz !== undefined ? { clockHz: num(a.clockHz, "clockHz") } : {}) });
    const pre = runTapeoutPrecheck({ template: shuttle, layout: res.layout, gds: res.gds, drc: res.drc, lvs: res.connectivity });
    runtimeOf(server, `live:digital:${res.module}`).layout = res.layout;
    let gdsPath: string | undefined;
    if (a.writeGds) {
      const dir = outDirOf(server);
      gdsPath = safeExportPath(dir, `${res.module}.gds`);
      writeFileSync(gdsPath, res.gds);
    }
    return { json: { module: res.module, shuttle: shuttle.id, stats: res.stats, drc: res.drc.length, connectivity: { clean: res.connectivity.clean, opens: res.connectivity.opens.slice(0, 5), shorts: res.connectivity.shorts.slice(0, 5) }, precheck: { pass: pre.pass, summary: pre.summary, items: pre.items.map((i) => `${i.status} ${i.label}: ${i.detail}`) }, gdsBytes: res.gds.length, ...(gdsPath ? { gdsPath } : {}), warnings: res.warnings.slice(0, 10) } };
  }),
  defTool("build_tapeout_bundle", (server, a) => {
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = toCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    const layout = rt.layout ?? (cell.layout?.chip || cell.layout?.harness ? cell.layout : undefined) ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
    rt.layout = layout;
    const drc = runDrc(layout);
    const lvs = runLvs(circuit, layout, { pdk: t.pdk });
    let pexSpice: string | undefined;
    try {
      pexSpice = extractParasiticSubckt(circuit, layout, { pdk: t.pdk }, { ports: layout.ports.filter((p) => p !== "0") }).spice;
    } catch {}
    const shuttle = a.shuttle ?? defaultShuttleForPdk(t.pdk, layout);
    const supplies = (circuit.globals ?? [])[0];
    const bundle = buildTapeoutBundle({
      shuttle,
      pdk: t.pdk,
      layout,
      circuit,
      drc,
      lvs,
      lefOptions: { pinDirections: cellPinDirections(cell) },
      ...(pexSpice ? { pexSpice } : {}),
      ...(cell.specs?.measurements.length ? { caceYaml: toCaceYaml(cell, t.pdk) } : {}),
      ...(rt.specs ? { specs: rt.specs } : {}),
      ...(supplies ? { powerNets: [supplies, "0"] as [string, string] } : {}),
      project: t.project.name,
      ...(a.top ? { top: String(a.top) } : {}),
      ...(a.author ? { author: a.author } : {}),
      ...(a.description ? { description: a.description } : {}),
    });
    const dir = resolveOutDir(server, a.outDir);
    const path = safeExportPath(dir, bundle.zipName);
    writeFileSync(path, bundle.zipBytes);
    const files = Object.keys(unpackZip(bundle.zipBytes));
    return { json: { cell: cell.name, zip: path, bytes: bundle.zipBytes.length, sha256: sha256Hex(bundle.zipBytes), shuttle: bundle.manifest.shuttle.id, dieArea: bundle.manifest.dieArea, precheck: { pass: bundle.precheck.pass, summary: bundle.precheck.summary, items: bundle.precheck.items.map((i) => `${i.status} ${i.label}: ${i.detail}`) }, drc: drc.length, lvsClean: lvs.clean, files } };
  }),
  defTool("export_design", (server, a) => {
    const format = String(a.format ?? "");
    if (!["spice", "xschem", "cace", "gds", "oasis", "lef", "lib"].includes(format)) {
      throw new ToolError(`Unknown export format "${format}". Choose one of: spice, xschem, cace, gds, oasis, lef, lib.`);
    }
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = toCircuit(cell, t.env).circuit;
    const safe = cell.name.replace(/[^A-Za-z0-9_-]+/g, "_") || "cell";
    const rt = runtimeOf(server, t.key(cell.name));
    const isBinary = format === "gds" || format === "oasis";
    const shouldWrite = typeof a.writeFiles === "boolean" ? a.writeFiles : isBinary || typeof a.outDir === "string";
    const textFiles: Record<string, string> = {};
    const binaryFiles: Record<string, Uint8Array> = {};

    if (format === "spice") {
      textFiles[`${safe}.spice`] = buildNetlist(circuit, t.pdk, { corner: t.project.corner });
    } else if (format === "xschem") {
      Object.assign(textFiles, exportXschem(cell, t.env));
    } else if (format === "cace") {
      textFiles["cace.yaml"] = toCaceYaml(cell, t.pdk);
      for (const tb of cellPerTestbench(cell)) {
        for (const [name, text] of Object.entries(exportXschem(tb.cell, t.env))) {
          const targetName = name === `${cell.name}.sch` ? caceTemplateName(cell, tb.name) : name;
          textFiles[targetName] = text;
        }
      }
    } else {
      const layout = rt.layout ?? (cell.layout?.chip || cell.layout?.harness ? cell.layout : undefined) ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
      rt.layout = layout;
      if (format === "gds") binaryFiles[`${safe}.gds`] = exportGds(layout, { pdk: t.pdk });
      else if (format === "oasis") binaryFiles[`${safe}.oas`] = exportOasis(layout, { pdk: t.pdk });
      else if (format === "lef") textFiles[`${safe}.lef`] = generateLef(layout, { pdk: t.pdk, pinDirections: cellPinDirections(cell) });
      else if (format === "lib") textFiles[`${safe}.lib`] = generateLiberty(characterizeLibertyAnalytical({ pdk: t.pdk, cellName: safe, layout }));
    }

    const written: string[] = [];
    let dir: string | undefined;
    if (shouldWrite) {
      dir = resolveOutDir(server, a.outDir);
      for (const [name, content] of Object.entries(textFiles)) {
        const dest = safeExportPath(dir, name);
        writeFileSync(dest, content, "utf8");
        written.push(dest);
      }
      for (const [name, bytes] of Object.entries(binaryFiles)) {
        const dest = safeExportPath(dir, name);
        writeFileSync(dest, bytes);
        written.push(dest);
      }
    }
    const binarySummary = Object.fromEntries(Object.entries(binaryFiles).map(([name, bytes]) => [name, { bytes: bytes.length, sha256: sha256Hex(bytes) }]));
    return {
      json: {
        format,
        cell: cell.name,
        ...(dir ? { outDir: dir } : {}),
        ...(written.length ? { written } : {}),
        ...(Object.keys(textFiles).length && !shouldWrite ? { files: textFiles } : { fileNames: [...Object.keys(textFiles), ...Object.keys(binaryFiles)] }),
        ...(Object.keys(binarySummary).length ? { binary: binarySummary } : {}),
      },
    };
  }),
  defTool("migrate_pdk", (server, a) => {
    const project = server.store.read();
    const from = pdkOf(project.pdk.id);
    const to = pdkOf(a.to);
    const res = migrateProjectPdk(project, from, to, { scaleVoltages: a.scaleVoltages ?? true, preserveAspectRatio: !a.keepWidths });
    const mode = a.mode ?? "report";
    let where = "not applied (dry run)";
    if (mode === "apply") {
      server.store.write(res.project);
      server.runtime.clear();
      where = "applied to the live project";
    } else if (mode === "experiment") {
      const name = a.experimentName ?? `migrated_${to.id.replace(/[^A-Za-z0-9_]/g, "_")}`;
      server.experiments.fork(name, res.project, `${from.id} → ${to.id}`);
      where = `forked as experiment "${name}"`;
    }
    return { json: { from: from.id, to: to.id, result: where, changes: res.report.slice(0, 40).map((e) => `${e.severity} ${e.cell}/${e.part} ${e.kind}: ${e.from} → ${e.to}${e.changes.length ? ` (${e.changes.join("; ")})` : ""}`), warnings: res.warnings } };
  }),
];
