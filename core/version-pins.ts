// Versions a run was made with, and the versions a project is pinned to (docs/ecosystem-plan.md G3).
// Pure: the app, the CLI and the MCP server find the running versions their own way (Node:
// core/versions-node.ts) and share what is compared and said here.
//
// - `RunVersions` is written into every simulation and sign-off result and into a tapeout bundle's
//   manifest: the app, the PDK, the simulator and the sign-off programs that made it.
// - `Project.pins` (core/model/types.ts) holds the versions the work must reproduce with; when the
//   running ones differ, `pinProblems` names each difference with what to do. "Tapeout freeze"
//   (`frozenPins`) sets them from what is installed now.

import type { Project, ProjectPins } from "./model/types.ts";

/** One program a run used: its version (null when it does not say) and where it was found. */
export interface ToolVersion {
  tool: string;
  version: string | null;
  /** bundled, env (LATCHWORKS_<TOOL>), addon or path. */
  source?: string;
}

/** What produced a result. */
export interface RunVersions {
  /** The Latchworks version ("dev" in a checkout without one). */
  app: string;
  pdk: { id: string; version: string };
  simulator?: { engine: string; version: string | null };
  /** The sign-off, EM or synthesis programs, in the order the run used them. */
  tools?: ToolVersion[];
}

/** The versions installed where a check runs; a key left out is not known here (not compared). */
export interface RunningVersions {
  app: string;
  /** The installed PDK package's version, for the project's own PDK. */
  pdkVersion?: string;
  /** Engine to version; null when that engine is not installed. */
  simulators?: Record<string, string | null>;
  /** Program to version; null when it is not installed. */
  tools?: Record<string, string | null>;
}

const isRecordOfText = (v: unknown): v is Record<string, string> => !!v && typeof v === "object" && !Array.isArray(v) && Object.values(v).every((x) => typeof x === "string" && x.trim() !== "");
const NAME = /^[A-Za-z0-9_.-]{1,40}$/;

/** A project's pins as saved, with anything that is not a pin dropped; undefined when none is left. */
export function readPins(raw: unknown): ProjectPins | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const r = raw as Record<string, unknown>;
  const out: ProjectPins = {};
  if (typeof r.app === "string" && r.app.trim() && versionRangeProblem(r.app) === null) out.app = r.app.trim();
  for (const k of ["simulators", "tools"] as const) {
    const v = r[k];
    if (!isRecordOfText(v)) continue;
    const kept = Object.fromEntries(Object.entries(v).filter(([n]) => NAME.test(n)).map(([n, x]) => [n, x.trim()]));
    if (Object.keys(kept).length) out[k] = kept;
  }
  if (typeof r.frozenAt === "string" && r.frozenAt) out.frozenAt = r.frozenAt;
  return Object.keys(out).length ? out : undefined;
}

// ---------- versions and ranges ----------

/** `0.3.23` as [0, 3, 23]; a missing part is 0; null when it does not start with a number. */
export function parseVersion(v: string): number[] | null {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2] ?? 0), Number(m[3] ?? 0)] : null;
}

const cmp = (a: number[], b: number[]) => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** Why a version range cannot be read, or null: exact (`0.3.23`), `^`, `~`, or comparators (`>=0.3 <0.4`). */
export function versionRangeProblem(range: string): string | null {
  const parts = range.trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return "an empty version range";
  for (const p of parts) if (!/^(\^|~|>=|<=|>|<|=)?v?\d+(\.\d+){0,2}$/.test(p)) return `"${p}" is not a version or a comparison (use 0.3.23, ^0.3.23, ~0.3.23 or >=0.3.23 <0.4.0)`;
  return null;
}

/** Whether `version` is in `range` (see versionRangeProblem). A version that is not a number matches only the same text. */
export function satisfiesVersion(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (!v || versionRangeProblem(range)) return version.trim() === range.trim();
  return range
    .trim()
    .split(/\s+/)
    .every((p) => {
      const m = /^(\^|~|>=|<=|>|<|=)?v?(.*)$/.exec(p)!;
      const op = m[1] ?? "=";
      const b = parseVersion(m[2])!;
      const given = m[2].split(".").length;
      // Caret: the same left-most non-zero part (^1.2 is 1.x, ^0.3.2 is 0.3.x, ^0.0.4 is 0.0.4 alone).
      if (op === "^") return cmp(v, b) >= 0 && (b[0] > 0 ? v[0] === b[0] : b[1] > 0 ? v[0] === 0 && v[1] === b[1] : v[0] === 0 && v[1] === 0 && (given < 3 || v[2] === b[2]));
      if (op === "~") return cmp(v, b) >= 0 && v[0] === b[0] && (given < 2 || v[1] === b[1]);
      if (op === ">=") return cmp(v, b) >= 0;
      if (op === "<=") return cmp(v, b) <= 0;
      if (op === ">") return cmp(v, b) > 0;
      if (op === "<") return cmp(v, b) < 0;
      // `=` or bare: the parts given must match (`0.3` is any 0.3.x).
      return v.slice(0, given).every((x, i) => x === b[i]);
    });
}

/** Two tool versions as the same release: equal text, or equal numbers where both have them. */
function sameToolVersion(pinned: string, running: string): boolean {
  if (pinned.trim() === running.trim()) return true;
  const a = parseVersion(pinned), b = parseVersion(running);
  return !!a && !!b && cmp(a, b) === 0 && pinned.split(".").length === running.split(".").length;
}

// ---------- the check ----------

/** One difference between a project's pins and what runs here. */
export interface PinProblem {
  id: string;
  title: string;
  fix: string;
}

const ACCEPT = "Install the pinned version, or freeze the pins again to accept this one.";

/** Each pin the running versions do not meet; empty when the project pins nothing. */
export function pinProblems(project: Pick<Project, "pins" | "pdk">, running: RunningVersions): PinProblem[] {
  const pins = project.pins;
  if (!pins) return [];
  const out: PinProblem[] = [];
  if (pins.app && !satisfiesVersion(running.app, pins.app)) out.push({ id: "pin-app", title: `Pinned to Latchworks ${pins.app}; this is ${running.app}.`, fix: "Open it with the pinned Latchworks, or freeze the pins again to accept this one." });
  // A frozen project holds its PDK to the version it names (project.pdk.version) too.
  if (running.pdkVersion !== undefined && running.pdkVersion !== project.pdk.version) out.push({ id: "pin-pdk", title: `Pinned to ${project.pdk.id} ${project.pdk.version}; ${running.pdkVersion} is installed.`, fix: ACCEPT });
  for (const [kind, label] of [["simulators", "simulator"], ["tools", "tool"]] as const) {
    for (const [name, want] of Object.entries(pins[kind] ?? {})) {
      const have = running[kind]?.[name];
      if (have === undefined) continue;
      if (have === null) out.push({ id: `pin-${label}-${name}`, title: `Pinned to ${name} ${want}, which is not installed.`, fix: ACCEPT });
      else if (!sameToolVersion(want, have)) out.push({ id: `pin-${label}-${name}`, title: `Pinned to ${name} ${want}; ${have} is installed.`, fix: ACCEPT });
    }
  }
  return out;
}

/** The pins "Tapeout freeze" sets: this Latchworks exactly, and every simulator and program installed with a version. */
export function frozenPins(running: RunningVersions, at: string): ProjectPins {
  const known = (r?: Record<string, string | null>) => Object.fromEntries(Object.entries(r ?? {}).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].trim() !== "" && e[1] !== "unknown"));
  const simulators = known(running.simulators);
  const tools = known(running.tools);
  return { app: running.app, ...(Object.keys(simulators).length ? { simulators } : {}), ...(Object.keys(tools).length ? { tools } : {}), frozenAt: at };
}

/** One line for a report: `Latchworks 0.3.23, sky130 0.0.1, ngspice 47, magic 8.3.709`. */
export function describeVersions(v: RunVersions): string {
  const parts = [`Latchworks ${v.app}`, `${v.pdk.id} ${v.pdk.version}`];
  if (v.simulator) parts.push(`${v.simulator.engine} ${v.simulator.version ?? "(version unknown)"}`);
  for (const t of v.tools ?? []) parts.push(`${t.tool} ${t.version ?? "(version unknown)"}`);
  return parts.join(", ");
}
