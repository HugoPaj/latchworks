// Generated circuits of any size, used by the benchmark and the speed regression test.

import type { BlockInstance, Circuit, DeviceInstance, Instance, Subcircuit } from "../core/netlist.ts";

const inverter = (id: string, a: string, y: string): DeviceInstance[] => [
  { id: `MP${id}`, device: "pmos", conn: { d: y, g: a, s: "vdd", b: "vdd" } },
  { id: `MN${id}`, device: "nmos", conn: { d: y, g: a, s: "gnd", b: "gnd" } },
];

const supply: Instance = { id: "DD", source: "voltage", conn: { p: "vdd", n: "gnd" }, dc: { supply: "default" } };
const drive = (period: number): Instance => ({
  id: "IN",
  source: "voltage",
  conn: { p: "n0", n: "gnd" },
  pulse: { v1: 0, v2: { supply: "default" }, delay: 0, rise: 100e-12, fall: 100e-12, width: period / 2, period },
});

/** Inverters per chain: short enough that an edge reaches the end well inside the run. */
const CHAIN = 10;

/**
 * `stages` inverters (2 x stages transistors) as chains of ten, every chain driven by the
 * same pulse, so every transistor switches during the run. Nets are n0 (the input) and
 * c<chain>_<stage>.
 */
export function inverterChain(stages: number, opts: { hierarchical?: boolean; stop?: number; step?: number } = {}): Circuit {
  const stop = opts.stop ?? 4e-9;
  const base = {
    format: "latchworks.circuit/0",
    ground: "gnd",
    globals: ["vdd"],
    analyses: [{ type: "tran" as const, step: opts.step ?? 10e-12, stop }],
  };
  const chains = Math.ceil(stages / CHAIN);
  const instances: Instance[] = [supply, drive(stop / 2)];
  if (!opts.hierarchical) {
    for (let s = 0; s < stages; s++) {
      const c = Math.floor(s / CHAIN);
      const i = s % CHAIN;
      instances.push(...inverter(String(s), i === 0 ? "n0" : `c${c}_${i}`, `c${c}_${i + 1}`));
    }
    return { ...base, name: `chain${stages}`, instances };
  }
  // Three levels: top -> segments of five inverters -> inverter. Two segments per chain.
  const per = CHAIN / 2;
  const inv: Subcircuit = { name: "inv", ports: ["a", "y"], instances: inverter("1", "a", "y") };
  const seg: Subcircuit = {
    name: "seg",
    ports: ["a", "y"],
    instances: Array.from({ length: per }, (_, i): BlockInstance => ({ id: `I${i}`, block: "inv", nets: [i === 0 ? "a" : `m${i}`, i === per - 1 ? "y" : `m${i + 1}`] })),
  };
  for (let c = 0; c < chains; c++) {
    instances.push({ id: `S${c}a`, block: "seg", nets: ["n0", `c${c}_${per}`] });
    if (c * CHAIN + per < stages) instances.push({ id: `S${c}b`, block: "seg", nets: [`c${c}_${per}`, `c${c}_${CHAIN}`] });
  }
  return { ...base, name: `chain${stages}h`, subcircuits: [inv, seg], instances };
}

/** A free-running ring of `stages` (odd) inverters; used for long runs with many time points. */
export function ringOscillator(stages: number, stop: number, step: number): Circuit {
  const instances: Instance[] = [supply];
  for (let i = 0; i < stages; i++) instances.push(...inverter(String(i), `n${i}`, `n${(i + 1) % stages}`));
  // A brief kick so the ring leaves its balanced operating point at once.
  instances.push({ id: "KICK", source: "voltage", conn: { p: "k", n: "gnd" }, pulse: { v1: 0, v2: { supply: "default" }, delay: 0, rise: 50e-12, fall: 50e-12, width: 100e-12, period: 1 } });
  instances.push({ id: "MNK", device: "nmos", conn: { d: "n0", g: "k", s: "gnd", b: "gnd" } });
  return { format: "latchworks.circuit/0", name: `ring${stages}`, ground: "gnd", globals: ["vdd"], instances, analyses: [{ type: "tran", step, stop }] };
}
