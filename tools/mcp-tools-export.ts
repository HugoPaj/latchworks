// MCP tools that produce files: the digital flow, the tapeout bundle, design export (SPICE, Xschem,
// CACE, GDS, OASIS, LEF, Liberty) and migrating a project to another PDK.

import { projectHardenInput } from "../app/src/model/digital-files.ts";
import { writeFileSync } from "node:fs";
import { runDigitalFlow, runTapeoutPrecheck, SHUTTLE_TEMPLATES } from "../core/digital-flow.ts";
import { exportGds, exportOasis, generateLayoutFromCell, runDrc, runLvs } from "../core/layout.ts";
import { characterizeLibertyAnalytical, generateLef, generateLiberty } from "../core/macro-char.ts";
import { buildNetlist } from "../core/netlist.ts";
import { migrateProjectPdk } from "../core/pdk-migrate.ts";
import { extractParasiticSubckt } from "../core/pex.ts";
import { buildTapeoutBundle, cellPinDirections, sha256Hex, unpackZip } from "../core/tapeout.ts";
import { buildSignoffJobs, readSignoffRun, signoffChecks } from "../core/signoff.ts";
import { runSignoffJobs } from "../core/physical-tools.ts";
import { techDir } from "../core/pdk-node.ts";
import { benchSources, layoutCircuit, toCircuit } from "../core/model/circuit.ts";
import { caceTemplateName, toCaceYaml } from "../app/src/model/specs.ts";
import { cellPerTestbench } from "../app/src/model/testbenches.ts";
import { exportXschem, xschemLeftOut } from "../core/model/xschem.ts";
import { defaultShuttleForPdk, hardenExtras, macroSummary, safeExportPath, writeMacroOut } from "./cli.ts";
import { isAbsolute, resolve } from "node:path";
import { hardenRtl, importMacroFolder } from "../core/digital-harden-node.ts";
import { macroModelView, projectMacroPrechecks, writeMacroDir } from "../core/digital-macro-node.ts";
import { patchProject } from "../core/agent-ops.ts";
import { signoffMacro, type MacroSignoffResult } from "./macro-signoff.ts";
import { type ToolDef, defTool, ToolError, pdkOf, num, target, cellArg, runtimeOf, outDirOf, resolveOutDir, withMacroFiles, projectFolderOf } from "./mcp-core.ts";
import { pinUsesProblem } from "../core/harness-submission.ts";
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
  defTool("import_hardened_macro", (server, a) => {
    if (typeof a.dir !== "string" || !a.dir) throw new ToolError("Say where the macro is: dir, the folder holding <cell>.gds, .lef, .cdl and .lib.");
    if (a.save && !server.opts.projectDir) throw new ToolError("save writes macros/<cell>/ into a project folder: start the server with --project <dir>, or import without save.");
    const project = server.store.read();
    const pdk = pdkOf(project.pdk.id);
    const dir = isAbsolute(a.dir) ? a.dir : resolve(server.opts.projectDir ?? process.cwd(), a.dir);
    let r: ReturnType<typeof importMacroFolder>;
    try {
      r = importMacroFolder(dir, pdk, { ...(a.cell ? { cell: String(a.cell) } : {}), ...(a.parentGround ? { parentGroundNet: String(a.parentGround) } : {}) });
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    if (!r.ok) return { json: { ok: false, error: r.error, fix: r.fix, notes: r.notes } };
    const saved = a.save ? writeMacroDir(server.opts.projectDir!, r.manifest, r.files) : null;
    return { json: { ok: true, ...macroSummary(r.manifest), warnings: r.warnings, notes: r.notes, behavioralSim: r.behavioral.ok ? { ok: true } : { ok: false, reason: r.behavioral.reason, fix: r.behavioral.fix }, saved } };
  }),
  defTool("harden_digital_block", async (server, a) => {
    if (a.save && !server.opts.projectDir) throw new ToolError("save writes macros/<top>/ into a project folder: start the server with --project <dir>, or harden without save.");
    if (a.signoff && !a.save) throw new ToolError("signoff checks the saved macro: add save=true.");
    if (!a.isolateGround && (a.dnwellTie || a.parentGround)) throw new ToolError("dnwellTie and parentGround set up an isolated ground: add isolateGround=true.");
    if (a.sdf && !a.outDir) throw new ToolError("sdf writes <top>.sdf beside <top>.spef in a folder: give outDir.");
    const project = server.store.read();
    const pdk = pdkOf(project.pdk.id);
    // The given RTL, else the project's: every file in rtl/ (headers inlined), its SDC and its top.
    const given = typeof a.verilog === "string" && a.verilog.trim() ? a.verilog : null;
    const fromProject = given ? null : projectHardenInput(project.digital);
    if (!given && !fromProject) throw new ToolError("Give the RTL as verilog, or write it in the Digital workspace first.");
    const outDir = a.outDir ? resolveOutDir(server, a.outDir) : null;
    const isolation = a.dnwellTie || a.parentGround ? { ...(a.dnwellTie ? { dnwellTieNet: String(a.dnwellTie) } : {}), ...(a.parentGround ? { parentGroundNet: String(a.parentGround) } : {}) } : true;
    const r = await hardenRtl({
      pdk,
      verilog: given ? { "rtl.v": given } : fromProject!.verilog,
      ...(a.top ? { top: String(a.top) } : fromProject?.top ? { top: fromProject.top } : {}),
      ...(a.sdc ? { sdc: String(a.sdc) } : fromProject?.sdc ? { sdc: fromProject.sdc } : {}),
      ...(a.clockMHz !== undefined ? { clockMHz: num(a.clockMHz, "clockMHz") } : project.digital?.clockMHz ? { clockMHz: project.digital.clockMHz } : {}),
      ...(a.utilization !== undefined ? { utilization: num(a.utilization, "utilization") } : {}),
      ...(a.maxLayer ? { maxRouteLayer: String(a.maxLayer).toUpperCase() as import("../core/layout-types.ts").LayerName } : {}),
      ...(a.eco === false ? { eco: false } : {}),
      ...(a.isolateGround ? { isolateGround: isolation } : {}),
      ...(a.xspice ? { xspice: true } : {}),
    });
    if (!r.ok) return { json: { ok: false, step: r.step, error: r.error, fix: r.fix, ...(r.stat ? { synthesis: r.stat } : {}), ...(r.log ? { logTail: r.log.split("\n").slice(-20).join("\n") } : {}) } };
    const m = r.harden.macro;
    if (a.sdf && r.harden.sdf === undefined) return { json: { ok: false, step: "sdf", error: r.warnings.find((w) => w.startsWith("The SDF")) ?? "The SDF was not written.", fix: "Fix the constraints it names, or harden without sdf." } };
    const worstSlack = Object.fromEntries(r.harden.sta.corners.map((c) => [c.corner, { setup: c.checks.setup.wns, hold: c.checks.hold.wns }]));
    const equivalence = r.equivalence.ran ? (r.equivalence.equivalent ? "proven" : "failed") : "structural";
    const extras = hardenExtras(m.manifest, r);
    const written = outDir
      ? writeMacroOut(outDir, m.manifest, m.files, { [`${m.manifest.cellName}.spef`]: m.spef, ...(a.sdf ? { [`${m.manifest.cellName}.sdf`]: r.harden.sdf! } : {}), "report.json": JSON.stringify({ steps: r.harden.steps, worstSlack, synthesis: r.stat, equivalence, ...extras, warnings: r.warnings }, null, 2) + "\n" })
      : [];
    const saved = a.save ? writeMacroDir(server.opts.projectDir!, m.manifest, m.files) : null;
    // The model on the cell of the macro's name, so a block of it simulates through it.
    let modelView: string | undefined;
    if (saved && m.files.xspice !== undefined) {
      const t = target(server, {});
      const res = patchProject(t.project, m.manifest.cellName, [{ op: "set_view", ...macroModelView(server.opts.projectDir!, m.manifest.cellName) }], t.pdk, { allowErrors: true });
      if (res.ok) {
        t.save(res.project);
        modelView = `${m.manifest.cellName}/xspice`;
      } else r.warnings.unshift(`The XSPICE model was not set as the view of ${m.manifest.cellName}: ${res.errors.join("; ")}`);
    }
    // signoff: the saved macro through the package's DRC and LVS decks at once.
    const signoff = saved && a.signoff ? macroSignoffJson(await signoffMacro(server.opts.projectDir!, m.manifest.cellName, pdk)) : undefined;
    return { json: { ok: signoff ? signoff.clean : true, engine: r.engine, ...macroSummary(m.manifest), synthesis: r.stat, steps: r.harden.steps, worstSlack, equivalence, ...extras, warnings: r.warnings.slice(0, 20), ...(written.length ? { written } : {}), saved, ...(modelView ? { modelView } : {}), ...(signoff ? { signoff } : {}) } };
  }),
  defTool("signoff_macro", async (server, a) => {
    if (!server.opts.projectDir && !server.appProject) throw new ToolError("signoff_macro reads macros/<cell>/ from the project folder: start the server with --project <dir>.");
    if (typeof a.cell !== "string" || !a.cell) throw new ToolError("Say which macro: cell, the name of a folder in macros/.");
    const project = server.store.read();
    const pdk = pdkOf(project.pdk.id);
    const minutes = a.timeoutMinutes === undefined ? 60 : num(a.timeoutMinutes, "timeoutMinutes");
    let r: MacroSignoffResult;
    try {
      r = await signoffMacro((server.opts.projectDir ?? server.appProject)!, a.cell, pdk, { ...(typeof a.checks === "string" && a.checks ? { checks: a.checks.split(",").map((c: string) => c.trim()).filter(Boolean) } : {}), timeoutMs: minutes * 60_000 });
    } catch (e) {
      throw new ToolError((e as Error).message);
    }
    return { json: macroSignoffJson(r) };
  }),
  defTool("build_tapeout_bundle", async (server, a) => {
    // As the CLI's --clock: a frequency above 0, in MHz.
    const clockMHz = a.clockMHz === undefined ? undefined : Number(a.clockMHz);
    if (clockMHz !== undefined && !(clockMHz > 0 && Number.isFinite(clockMHz))) throw new ToolError("clockMHz is the clock's frequency in MHz, a number above 0 (for example 50).");
    const t = target(server, a);
    const cell = cellArg(t.project, a.cell);
    const circuit = layoutCircuit(cell, t.env).circuit;
    const rt = runtimeOf(server, t.key(cell.name));
    const layout = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
    rt.layout = layout;
    const usesProblem = a.uses ? pinUsesProblem(layout, a.uses as Record<string, string>) : null;
    if (usesProblem) throw new ToolError(`${usesProblem} Nothing was written.`);
    withMacroFiles(server, layout, t.pdk);
    const drc = runDrc(layout);
    const lvs = runLvs(circuit, layout, { pdk: t.pdk });
    let pexSpice: string | undefined;
    try {
      pexSpice = extractParasiticSubckt(circuit, layout, { pdk: t.pdk }, { ports: layout.ports.filter((p) => p !== "0"), mode: "distributed" }).spice;
    } catch {}
    // The foundry decks for the precheck: run now (signoff=true), else the ones already run on this layout.
    let signoff = rt.signoff?.layout === layout ? rt.signoff.runs.filter((r) => /^(drc|lvs)-/.test(r.check)) : undefined;
    if (a.signoff) {
      let dir = "";
      try {
        dir = techDir(t.pdk);
      } catch {}
      const jobs = buildSignoffJobs(
        signoffChecks(t.pdk)
          .filter((c) => c.kind === "drc" || c.kind === "lvs")
          .map((c) => c.check),
        { pdk: t.pdk, layout, circuit },
      );
      const runs = jobs.length ? await runSignoffJobs(jobs, { techDir: dir }) : [];
      signoff = jobs.map((job, i) => {
        const r = readSignoffRun(job, runs[i]);
        return { check: r.check, status: r.status, clean: r.clean, summary: r.summary };
      });
      rt.signoff = { layout, runs: signoff };
    }
    const shuttle = a.shuttle ?? defaultShuttleForPdk(t.pdk, layout);
    const supplies = (circuit.globals ?? [])[0];
    const bundle = buildTapeoutBundle({
      shuttle,
      pdk: t.pdk,
      layout,
      circuit,
      benchSources: benchSources(cell, t.env),
      drc,
      lvs,
      lefOptions: { pinDirections: cellPinDirections(cell) },
      ...(pexSpice ? { pexSpice } : {}),
      ...(cell.specs?.measurements.length ? { caceYaml: toCaceYaml(cell, t.pdk) } : {}),
      ...(rt.specs ? { specs: rt.specs } : {}),
      ...(supplies ? { powerNets: [supplies, circuit.ground ?? "0"] as [string, string] } : {}),
      project: a.title ? String(a.title) : t.project.name,
      ...(a.uses ? { pinUses: Object.fromEntries(Object.entries(a.uses as Record<string, unknown>).map(([k, v]) => [k, String(v)])) } : {}),
      ...(clockMHz !== undefined ? { clockHz: clockMHz * 1e6 } : {}),
      ...(a.top ? { top: String(a.top) } : {}),
      ...(a.author ? { author: a.author } : {}),
      ...(a.description ? { description: a.description } : {}),
      ...(signoff?.length ? { signoff } : {}),
      ...(projectFolderOf(server) ? { macroChecks: projectMacroPrechecks(projectFolderOf(server)!, layout, t.pdk, circuit.ground ?? "0") } : {}),
    });
    const dir = resolveOutDir(server, a.outDir);
    const path = safeExportPath(dir, bundle.zipName);
    writeFileSync(path, bundle.zipBytes);
    const files = Object.keys(unpackZip(bundle.zipBytes));
    return { json: { cell: cell.name, zip: path, bytes: bundle.zipBytes.length, sha256: sha256Hex(bundle.zipBytes), shuttle: bundle.manifest.shuttle.id, dieArea: bundle.manifest.dieArea, precheck: { pass: bundle.precheck.pass, summary: bundle.precheck.summary, items: bundle.precheck.items.map((i) => `${i.status} ${i.label}: ${i.detail}`) }, drc: drc.length, lvsClean: lvs.clean, files, ...(bundle.notes.length ? { notes: bundle.notes } : {}) } };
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
      const layout = rt.layout ?? cell.layout ?? generateLayoutFromCell(circuit, { pdk: t.pdk }, { ports: layoutPorts(circuit, cell), name: cell.name.replace(/[^A-Za-z0-9_]/g, "_") });
      rt.layout = layout;
      if (format === "gds" || format === "oasis") withMacroFiles(server, layout, t.pdk);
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
        ...(format === "xschem" && xschemLeftOut(cell, t.env) ? { notExported: xschemLeftOut(cell, t.env) } : {}),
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
      server.savedLayouts?.clear();
      where = "applied to the live project";
    } else if (mode === "experiment") {
      const name = a.experimentName ?? `migrated_${to.id.replace(/[^A-Za-z0-9_]/g, "_")}`;
      server.experiments.fork(name, res.project, `${from.id} → ${to.id}`);
      where = `forked as experiment "${name}"`;
    }
    return { json: { from: from.id, to: to.id, result: where, changes: res.report.slice(0, 40).map((e) => `${e.severity} ${e.cell}/${e.part} ${e.kind}: ${e.from} → ${e.to}${e.changes.length ? ` (${e.changes.join("; ")})` : ""}`), warnings: res.warnings } };
  }),
];

/** A macro sign-off for the JSON result: each deck's summary and its first findings with their fix. */
function macroSignoffJson(r: MacroSignoffResult) {
  return {
    macro: r.cell,
    clean: r.clean,
    ...(r.stale ? { stale: "The files were changed after the macro was saved, so the result is not recorded. Harden or import it again." } : {}),
    recorded: r.recorded,
    reports: r.reports.map((x) => ({ check: x.check, status: x.status, clean: x.clean, summary: x.summary, ...(x.fix ? { fix: x.fix } : {}), ...(x.note ? { note: x.note } : {}), findings: x.findings.length, first: x.findings.slice(0, 8).map((f) => ({ rule: f.rule, message: f.message, fix: f.fix })) })),
  };
}
