// The versions installed here (Node: the CLI, the MCP server, the dev backend), for the records
// runs carry and the pins a project holds (core/version-pins.ts). Each program is asked once per
// process: its version does not change while the process runs.

import type { Pdk } from "./pdk.ts";
import type { Project } from "./model/types.ts";
import { appVersion } from "./digital-harden-node.ts";
import { detectTool, PHYSICAL_TOOLS, type PhysicalTool } from "./physical-tools.ts";
import { SIMULATOR_ENGINES, SIMULATORS, type SimulatorEngine } from "./simulators.ts";
import type { RunVersions, RunningVersions, ToolVersion } from "./version-pins.ts";

const simulatorVersions = new Map<string, Promise<string | null>>();
const toolVersions = new Map<string, ToolVersion & { available: boolean }>();

/** A simulator's version as its adapter reports it (ngspice: the bundled 47); null when it is not installed. */
export function simulatorVersion(engine: SimulatorEngine): Promise<string | null> {
  let v = simulatorVersions.get(engine);
  if (!v) {
    v = SIMULATORS[engine]
      .detect()
      .then((d) => (d.available ? (d.version ?? "unknown") : null))
      .catch(() => null);
    simulatorVersions.set(engine, v);
  }
  return v;
}

/** A sign-off or synthesis program's version and where it is found (`detectTool`); version null when it does not say. */
export function toolVersion(tool: PhysicalTool): ToolVersion & { available: boolean } {
  let t = toolVersions.get(tool);
  if (!t) {
    const d = detectTool(tool);
    t = { tool, version: d.version, available: d.available, ...(d.source ? { source: d.source } : {}) };
    toolVersions.set(tool, t);
  }
  return t;
}

/** What a simulation of `project` on `engine` is made with, for its result. */
export async function simulationVersions(project: Pick<Project, "pdk">, pdk: Pdk | null, engine: SimulatorEngine): Promise<RunVersions> {
  return { app: appVersion(), pdk: { id: project.pdk.id, version: pdk?.version ?? project.pdk.version }, simulator: { engine, version: await simulatorVersion(engine) } };
}

/**
 * What sign-off runs were made with: the app, the PDK and each program their reports name
 * (`SignoffReport.tools`), once. A program whose run did not know its version (one on PATH or
 * named by LATCHWORKS_<TOOL>, with no tool.json) is asked here, once per process (`toolVersion`
 * finds the same program the run did).
 */
export function signoffVersions(pdk: Pdk, tools: ToolVersion[]): RunVersions {
  const seen = new Map<string, ToolVersion>();
  for (const t of tools) {
    if (seen.has(t.tool)) continue;
    const asked = t.version === null && (PHYSICAL_TOOLS as string[]).includes(t.tool) ? toolVersion(t.tool as PhysicalTool) : null;
    seen.set(t.tool, asked?.available && asked.version ? { ...t, version: asked.version } : t);
  }
  return { app: appVersion(), pdk: { id: pdk.id, version: pdk.version }, tools: [...seen.values()] };
}

/**
 * The versions installed here that `pins` asks about (all of them with `everything`, for
 * "Tapeout freeze"): the app, the project's PDK, and each pinned simulator and program.
 */
export async function runningVersions(project: Pick<Project, "pins">, pdk: Pdk | null, opts: { everything?: boolean } = {}): Promise<RunningVersions> {
  const pins = project.pins;
  const out: RunningVersions = { app: appVersion(), ...(pdk ? { pdkVersion: pdk.version } : {}) };
  const engines = opts.everything ? SIMULATOR_ENGINES : (Object.keys(pins?.simulators ?? {}).filter((e) => (SIMULATOR_ENGINES as string[]).includes(e)) as SimulatorEngine[]);
  if (engines.length || pins?.simulators) out.simulators = Object.fromEntries(await Promise.all(engines.map(async (e) => [e, await simulatorVersion(e)] as const)));
  const tools = opts.everything ? PHYSICAL_TOOLS : (Object.keys(pins?.tools ?? {}).filter((t) => (PHYSICAL_TOOLS as string[]).includes(t)) as PhysicalTool[]);
  if (tools.length || pins?.tools) out.tools = Object.fromEntries(tools.map((t) => [t, toolVersion(t).available ? (toolVersion(t).version ?? "unknown") : null]));
  return out;
}
