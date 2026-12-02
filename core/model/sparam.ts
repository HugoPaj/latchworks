// The Touchstone S-parameter block (`sparam` part): its data parsed and its SPICE model
// synthesized once per distinct file and settings (core/touchstone.ts), shared by the
// netlister (circuit.ts), the checks and the properties panel.
// Pure: runs in the UI and in Node.

import { checkTouchstonePassivity, parseTouchstone, synthesizeTouchstoneSubckt, type PassivityReport, type TouchstoneData, type TouchstoneSubcktResult } from "../touchstone.ts";
import type { Part } from "./types.ts";

export interface SparamModel {
  /** Ports the symbol shows (the part's `ports`, 2 by default). */
  ports: number;
  /** The parsed file; null when there is none or it could not be read. */
  data: TouchstoneData | null;
  /** Why there is no usable model (no file, a parse error, a port-count mismatch, not S data). */
  error: string | null;
  passivity: PassivityReport | null;
  /** Name of the synthesized subcircuit: equal files and settings share one. */
  subcktName: string;
  /** Key that identifies the model (file text and fit settings). */
  key: string;
}

/** Ports a `sparam` part shows: its `ports`, else the file's, else 2. */
export function sparamPorts(part: Pick<Part, "ports">): number {
  const n = part.ports ?? 2;
  return Number.isInteger(n) && n >= 1 && n <= 32 ? n : 2;
}

/** FNV-1a, 32 bit, as 8 hex digits. */
function hash(text: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

const MAX_CACHE = 32;
const parsed = new Map<string, { data: TouchstoneData | null; error: string | null; passivity: PassivityReport | null }>();
const synthesized = new Map<string, TouchstoneSubcktResult>();

function remember<V>(map: Map<string, V>, key: string, make: () => V): V {
  const hit = map.get(key);
  if (hit) {
    map.delete(key);
    map.set(key, hit);
    return hit;
  }
  const v = make();
  map.set(key, v);
  while (map.size > MAX_CACHE) map.delete(map.keys().next().value!);
  return v;
}

/** The parsed Touchstone data of a `sparam` part, its diagnostics and the name its model goes by. */
export function sparamModel(part: Pick<Part, "touchstone" | "touchstoneName" | "ports" | "sparamFitOrder" | "enforcePassivity">): SparamModel {
  const ports = sparamPorts(part);
  const text = part.touchstone ?? "";
  const fit = part.sparamFitOrder ?? 3;
  const enforce = part.enforcePassivity ?? true;
  const key = hash(`${ports}|${fit}|${enforce}|${text}`);
  const subcktName = `sparam_${key}`;
  if (!text.trim()) return { ports, data: null, error: "No Touchstone file is loaded.", passivity: null, subcktName, key };
  const p = remember(parsed, `${ports}|${hash(text)}|${text.length}`, () => {
    try {
      let data: TouchstoneData;
      try {
        data = parseTouchstone(text, ports);
      } catch (e) {
        // The data may hold another port count than the block shows: read it unhinted to say so.
        try {
          data = parseTouchstone(text);
        } catch {
          throw e;
        }
      }
      if (data.parameter !== "S") return { data, error: `The file holds ${data.parameter}-parameters; only S-parameters can be simulated.`, passivity: null };
      if (data.freq.length === 0) return { data, error: "The file has no frequency points.", passivity: null };
      return { data, error: null, passivity: checkTouchstonePassivity(data, 1e-3) };
    } catch (e) {
      return { data: null, error: `The Touchstone file could not be read: ${(e as Error).message}`, passivity: null };
    }
  });
  let error = p.error;
  if (!error && p.data && p.data.ports !== ports) error = `The file has ${p.data.ports} port${p.data.ports === 1 ? "" : "s"} but the block shows ${ports}.`;
  return { ports, data: p.data, error, passivity: p.passivity, subcktName, key };
}

/** The synthesized subcircuit (ports p1..pN, referenced to ground) of a `sparam` part; throws when the model is not usable. */
export function sparamSubckt(part: Pick<Part, "name" | "touchstone" | "touchstoneName" | "ports" | "sparamFitOrder" | "enforcePassivity">): TouchstoneSubcktResult & { subcktName: string } {
  const m = sparamModel(part);
  if (m.error || !m.data) throw new Error(`${part.name}: ${m.error ?? "no Touchstone data"}`);
  const data = m.data;
  const res = remember(synthesized, m.key, () =>
    synthesizeTouchstoneSubckt(data, m.subcktName, { polesPerDecade: part.sparamFitOrder ?? 3, enforcePassivity: part.enforcePassivity ?? true }),
  );
  return { ...res, subcktName: m.subcktName };
}
