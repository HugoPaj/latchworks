// The SDC reader of the foundry digital flow's static timing (`core/digital-sta.ts` is the entry),
// built on the Tcl interpreter (`core/tcl.ts`): variables, expr, loops and procs work as in Tcl, and
// each Phase 1 command is a Tcl command that fills `SdcConstraints`. Anything outside the Phase 1
// envelope is refused with the line and what to do.
//
// Pure and deterministic: no Node or DOM imports, no PDK names, no clocks or random numbers.

import { Tcl, TclError, globMatch, parseList, formatList } from "./tcl.ts";
import { emptySdc, generatedWaveform, type SdcClock, type SdcConstraints, type SdcDrivingCell, type SdcGeneratedClock, type StaPort } from "./digital-sta-types.ts";

const ENVELOPE =
  "The Phase 1 timing envelope is: clocks from input ports (create_clock) through buffers, inverters and integrated clock-gating cells, generated clocks (create_generated_clock -divide_by / -multiply_by / -invert), edge-triggered flops, set_input_delay / set_output_delay against a clock, set_false_path from or to ports or between clocks, set_clock_groups, set_clock_uncertainty, set_driving_cell / set_input_transition / set_load, and the max fanout, capacitance and transition limits.";

const REFUSED: Record<string, string> = {
  set_multicycle_path: "Multicycle paths are not timed in Phase 1: register the path so it closes in one cycle, or remove the exception and relax the clock period.",
  set_clock_latency: "Clock latency comes from the propagated clock tree in Phase 1: remove set_clock_latency (the skew at each flop is measured, or given per flop as clockArrivals).",
  set_max_delay: "Point-to-point delay constraints are not timed in Phase 1: register both ends and constrain them with the clock, or use set_false_path for a path that is not timed.",
  set_min_delay: "Point-to-point delay constraints are not timed in Phase 1: register both ends and constrain them with the clock.",
  set_case_analysis: "Case analysis is not supported in Phase 1: tie the pin in the RTL so synthesis removes the logic.",
  set_disable_timing: "Disabling timing arcs is not supported in Phase 1: use set_false_path from or to the port instead.",
  set_clock_gating_check: "Clock gating is checked on integrated clock-gating cells from their Liberty (clock_gating_integrated_cell) in Phase 1: map the gating onto the package's ICG cell and remove set_clock_gating_check.",
  set_timing_derate: "Derates are not read from SDC in Phase 1: the SS, TT and FF corners carry the margin; give an OCV clock derate with the timer's clockDerate option instead, and remove set_timing_derate.",
  set_clock_transition: "The clock slew is computed through the clock tree in Phase 1: give the clock port's slew with set_input_transition instead.",
  set_clock_sense: "Clock sense is not supported in Phase 1: clocks pass through buffers and inverters only.",
  set_data_check: "Data-to-data checks are not supported in Phase 1: register the signals instead.",
  set_operating_conditions: "Operating conditions come from the package's SS, TT and FF corners: remove set_operating_conditions.",
  set_wire_load_model: "Wire load comes from placement and routing, not a wire load model: remove set_wire_load_model.",
  set_ideal_network: "Ideal networks are not supported in Phase 1: the clock tree is propagated.",
};

interface ParsedArgs {
  flags: Set<string>;
  values: Map<string, string>;
  multi: Map<string, string[]>;
  pos: string[];
}

function parseArgs(argv: string[], spec: { flags?: string[]; values?: string[]; multi?: string[] }): ParsedArgs {
  const cmd = argv[0];
  const out: ParsedArgs = { flags: new Set(), values: new Map(), multi: new Map(), pos: [] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("-") && a.length > 1 && !/^-(\d|\.\d)/.test(a)) {
      if (spec.flags?.includes(a)) out.flags.add(a);
      else if (spec.values?.includes(a) || spec.multi?.includes(a)) {
        if (i + 1 >= argv.length) throw new TclError(`${cmd}: ${a} needs a value. Give it after the option, as in ${cmd} ${a} <value>.`);
        const v = argv[++i];
        if (spec.multi?.includes(a)) out.multi.set(a, [...(out.multi.get(a) ?? []), v]);
        else out.values.set(a, v);
      } else throw new TclError(`${cmd}: option ${a} is not supported in Phase 1. Remove it. ${ENVELOPE}`);
    } else out.pos.push(a);
  }
  return out;
}

function num(cmd: string, what: string, s: string): number {
  const v = Number(s);
  if (s.trim() === "" || !Number.isFinite(v)) throw new TclError(`${cmd}: ${what} "${s}" is not a number. Give it in ns or pF as a plain number.`);
  return v;
}

export interface SdcParseOptions {
  /** The design's ports, so get_ports, all_inputs and all_outputs resolve and unknown names are refused. */
  ports?: StaPort[];
  /** Every instance pin (`inst/pin`), for get_pins. */
  pins?: string[];
  design?: string;
}

/** What every command handler shares: the constraints being filled and the name resolvers. */
interface SdcEnv {
  sdc: SdcConstraints;
  opts: SdcParseOptions;
  /** The design's signal ports (undefined: not given, any name is taken). */
  ports: StaPort[] | undefined;
  portNames: string[] | undefined;
  objects: (cmd: string, arg: string, def: "port" | "clock" | "pin") => { kind: string; name: string }[];
  portsOf: (cmd: string, args: string[]) => string[];
  clockOf: (cmd: string, v: string) => string;
}

function sdcEnv(sdc: SdcConstraints, opts: SdcParseOptions): SdcEnv {
  const ports = opts.ports?.filter((p) => p.use !== "power" && p.use !== "ground");
  const portNames = ports?.map((p) => p.name);
  const objects = (cmd: string, arg: string, def: "port" | "clock" | "pin"): { kind: string; name: string }[] =>
    parseList(arg).map((e) => {
      const m = /^(port|clock|pin|design):([\s\S]*)$/.exec(e);
      const o = m ? { kind: m[1], name: m[2] } : { kind: def, name: e };
      if (o.kind === "port" && portNames && !portNames.includes(o.name)) throw new TclError(`${cmd}: no port named "${o.name}". The design's ports are ${portNames.join(", ")}.`);
      if (o.kind === "clock" && !sdc.clocks.some((c) => c.name === o.name)) throw new TclError(`${cmd}: no clock named "${o.name}". Define it with create_clock before this line.`);
      return o;
    });
  const portsOf = (cmd: string, args: string[]): string[] => {
    const out: string[] = [];
    for (const a of args)
      for (const o of objects(cmd, a, "port")) {
        if (o.kind !== "port") throw new TclError(`${cmd}: ${o.kind} ${o.name} is not a port. Name ports with [get_ports ...].`);
        out.push(o.name);
      }
    return out;
  };
  const clockOf = (cmd: string, v: string): string => {
    const os = objects(cmd, v, "clock");
    if (os.length !== 1 || os[0].kind !== "clock") throw new TclError(`${cmd}: -clock takes one clock. Give it as -clock <name> or -clock [get_clocks <name>].`);
    return os[0].name;
  };
  return { sdc, opts, ports, portNames, objects, portsOf, clockOf };
}

/** get_ports / get_clocks / get_pins, all_clocks / all_inputs / all_outputs, current_design, set_units and the commands read and ignored. */
function registerQueries(tcl: Tcl, env: SdcEnv): void {
  const { sdc, opts, ports, portNames } = env;
  const getter = (kind: "port" | "clock" | "pin", universe: () => string[] | undefined) => (argv: string[]) => {
    const a = parseArgs(argv, { flags: ["-quiet", "-regexp", "-nocase"], values: ["-filter", "-of_objects"] });
    if (a.values.has("-filter") || a.values.has("-of_objects")) throw new TclError(`${argv[0]}: -filter and -of_objects are not supported in Phase 1. Name the objects or use a glob pattern.`);
    const all = universe();
    const out: string[] = [];
    for (const pat of a.pos.flatMap((p) => parseList(p))) {
      if (!all) {
        out.push(`${kind}:${pat}`);
        continue;
      }
      const hit = all.filter((n) => globMatch(pat, n, a.flags.has("-nocase")));
      if (hit.length === 0 && !a.flags.has("-quiet")) throw new TclError(`${argv[0]}: nothing matches "${pat}". Known: ${all.slice(0, 20).join(", ")}${all.length > 20 ? ", ..." : ""}.`);
      for (const h of hit) if (!out.includes(`${kind}:${h}`)) out.push(`${kind}:${h}`);
    }
    return formatList(out);
  };

  tcl.register("get_ports", getter("port", () => portNames));
  tcl.register("get_clocks", getter("clock", () => sdc.clocks.map((c) => c.name)));
  tcl.register("get_pins", getter("pin", () => opts.pins));
  tcl.register("all_clocks", () => formatList(sdc.clocks.map((c) => `clock:${c.name}`)));
  tcl.register("all_inputs", (argv) => {
    const a = parseArgs(argv, { flags: ["-no_clocks"] });
    const clockPorts = new Set(sdc.clocks.flatMap((c) => c.sources));
    return formatList((ports ?? []).filter((p) => p.direction === "input" && !(a.flags.has("-no_clocks") && clockPorts.has(p.name))).map((p) => `port:${p.name}`));
  });
  tcl.register("all_outputs", () => formatList((ports ?? []).filter((p) => p.direction === "output").map((p) => `port:${p.name}`)));
  tcl.register("current_design", () => `design:${opts.design ?? ""}`);
  for (const ignored of ["set_propagated_clock", "group_path", "set_max_area", "set_dont_touch", "set_dont_use"]) tcl.register(ignored, () => "");
  tcl.register("set_units", (argv) => {
    const a = parseArgs(argv, { values: ["-time", "-capacitance", "-resistance", "-voltage", "-current", "-power"] });
    const want: Record<string, RegExp> = { "-time": /^1?ns$/i, "-capacitance": /^1?pf$/i, "-resistance": /^1?kohm$/i, "-voltage": /^1?v$/i, "-current": /^1?ma$/i, "-power": /^1?mw$/i };
    for (const [k, v] of a.values) if (!want[k].test(v)) throw new TclError(`set_units ${k} ${v}: the timer reads SDC in ns, pF and kOhm. Convert the values and give set_units -time ns -capacitance pF.`);
    return "";
  });
}

function registerCreateClock(tcl: Tcl, env: SdcEnv): void {
  const { sdc, objects } = env;
  tcl.register("create_clock", (argv) => {
    const a = parseArgs(argv, { flags: ["-add"], values: ["-name", "-period", "-waveform", "-comment"] });
    if (!a.values.has("-period")) throw new TclError("create_clock: -period is missing. Give the period in ns, as in create_clock -name clk -period 10 [get_ports clk].");
    const period = num("create_clock", "-period", a.values.get("-period")!);
    if (!(period > 0)) throw new TclError("create_clock: -period must be above 0 ns.");
    const sources: string[] = [];
    for (const p of a.pos)
      for (const o of objects("create_clock", p, "port")) {
        if (o.kind !== "port") throw new TclError(`create_clock on ${o.kind} ${o.name} is outside Phase 1. Define the clock on the input port that brings it in, as in create_clock [get_ports clk].`);
        sources.push(o.name);
      }
    const name = a.values.get("-name") ?? sources[0];
    if (!name) throw new TclError("create_clock: a virtual clock needs -name. Give -name <clock>, or name the clock's port.");
    let waveform: [number, number] = [0, period / 2];
    if (a.values.has("-waveform")) {
      const w = parseList(a.values.get("-waveform")!).map((x) => num("create_clock", "-waveform edge", x));
      if (w.length !== 2 || !(w[0] >= 0 && w[1] > w[0] && w[1] - w[0] < period))
        throw new TclError("create_clock: -waveform takes two edges {rise fall} with 0 <= rise < fall and fall - rise below the period. Phase 1 takes one rise and one fall per period.");
      waveform = [w[0], w[1]];
    }
    const i = sdc.clocks.findIndex((c) => c.name === name);
    const clock: SdcClock = { name, period, waveform, sources };
    if (i >= 0) sdc.clocks[i] = clock;
    else sdc.clocks.push(clock);
    return `clock:${name}`;
  });
}

/** A generated clock's -source or target: one port or `inst/pin` of the design. */
function generatedNode(env: SdcEnv, cmd: string, v: string, what: string): string {
  const { opts, portNames } = env;
  const os = parseList(v).map((e) => {
    const m = /^(port|clock|pin|design):([\s\S]*)$/.exec(e);
    return m ? { kind: m[1], name: m[2] } : { kind: e.includes("/") ? "pin" : "port", name: e };
  });
  if (os.length !== 1 || (os[0].kind !== "port" && os[0].kind !== "pin")) throw new TclError(`${cmd}: ${what} takes one port or pin. Give it as [get_ports name] or [get_pins inst/pin].`);
  const o = os[0];
  if (o.kind === "port" && portNames && !portNames.includes(o.name)) throw new TclError(`${cmd}: no port named "${o.name}". The design's ports are ${portNames.join(", ")}.`);
  if (o.kind === "pin" && opts.pins && !opts.pins.includes(o.name)) throw new TclError(`${cmd}: no pin named "${o.name}". Name it as inst/pin.`);
  return o.name;
}

/** -divide_by / -multiply_by: a whole number of 1 or more, or undefined when not given. */
function wholeOption(cmd: string, values: Map<string, string>, k: string): number | undefined {
  if (!values.has(k)) return undefined;
  const v = num(cmd, k, values.get(k)!);
  if (!Number.isInteger(v) || v < 1) throw new TclError(`${cmd}: ${k} must be a whole number of 1 or more (got ${values.get(k)}).`);
  return v;
}

/** The master of a generated clock: -master_clock, else the one clock defined on its -source port ("" for a pin source, which the timer resolves). */
function generatedMaster(env: SdcEnv, cmd: string, a: ParsedArgs, source: string, name: string): string {
  const { sdc, objects } = env;
  let master = "";
  if (a.values.has("-master_clock")) {
    const os = objects(cmd, a.values.get("-master_clock")!, "clock");
    if (os.length !== 1 || os[0].kind !== "clock") throw new TclError(`${cmd}: -master_clock takes one clock.`);
    master = os[0].name;
  } else {
    const on = sdc.clocks.filter((c) => c.sources.includes(source) && c.name !== name);
    if (on.length > 1) throw new TclError(`${cmd}: clocks ${on.map((c) => c.name).join(", ")} are all defined on ${source}. Name the master with -master_clock.`);
    if (on.length === 1) master = on[0].name;
    // A pin source (a divider flop's clock pin) is resolved by the timer: the one clock that reaches it.
    else if (!source.includes("/")) throw new TclError(`${cmd}: no clock is defined on ${source}. Define the master with create_clock on that port before this line, or give -master_clock.`);
  }
  if (master === name) throw new TclError(`${cmd}: ${name} cannot be its own master.`);
  return master;
}

function registerGeneratedClock(tcl: Tcl, env: SdcEnv): void {
  const { sdc } = env;
  tcl.register("create_generated_clock", (argv) => {
    const cmd = "create_generated_clock";
    for (const bad of ["-edges", "-edge_shift"])
      if (argv.includes(bad))
        throw new TclError(`${cmd} ${bad} is not supported in Phase 1. Describe the clock with -divide_by N, -multiply_by N and/or -invert (with -duty_cycle), or bring it in on its own input port with create_clock.`);
    for (const bad of ["-combinational", "-preinvert"])
      if (argv.includes(bad)) throw new TclError(`${cmd} ${bad} is not supported in Phase 1. Define the clock at the output of the cell that divides or inverts it, with -source on the master's pin.`);
    const a = parseArgs(argv, { flags: ["-invert", "-add"], values: ["-name", "-source", "-divide_by", "-multiply_by", "-duty_cycle", "-master_clock", "-comment"] });
    if (!a.values.has("-source")) throw new TclError(`${cmd}: -source is missing. Name the master clock's port or pin, as in ${cmd} -name div2 -source [get_ports clk] -divide_by 2 [get_pins div_reg/Q].`);
    const source = generatedNode(env, cmd, a.values.get("-source")!, "-source");
    if (a.pos.length !== 1) throw new TclError(`${cmd}: give the one port or pin the clock is generated on, as in ${cmd} ... [get_pins div_reg/Q].`);
    const target = generatedNode(env, cmd, a.pos[0], "the target");
    const divideBy = wholeOption(cmd, a.values, "-divide_by"), multiplyBy = wholeOption(cmd, a.values, "-multiply_by");
    if (divideBy !== undefined && multiplyBy !== undefined) throw new TclError(`${cmd}: give -divide_by or -multiply_by, not both.`);
    const invert = a.flags.has("-invert");
    if (divideBy === undefined && multiplyBy === undefined && !invert) throw new TclError(`${cmd}: say how the clock derives from its master: -divide_by N, -multiply_by N or -invert.`);
    let dutyCycle: number | undefined;
    if (a.values.has("-duty_cycle")) {
      dutyCycle = num(cmd, "-duty_cycle", a.values.get("-duty_cycle")!);
      if (!(dutyCycle > 0 && dutyCycle < 100)) throw new TclError(`${cmd}: -duty_cycle is a percentage above 0 and below 100.`);
    }
    const name = a.values.get("-name") ?? target;
    const master = generatedMaster(env, cmd, a, source, name);
    const generated: SdcGeneratedClock = { master, source, ...(divideBy !== undefined ? { divideBy } : {}), ...(multiplyBy !== undefined ? { multiplyBy } : {}), ...(invert ? { invert } : {}), ...(dutyCycle !== undefined ? { dutyCycle } : {}) };
    const m = master ? sdc.clocks.find((c) => c.name === master) : undefined;
    const w = m && m.period > 0 ? generatedWaveform(m, generated) : { period: 0, waveform: [0, 0] as [number, number] };
    const clock: SdcClock = { name, period: w.period, waveform: w.waveform, sources: [target], generated };
    const i = sdc.clocks.findIndex((c) => c.name === name);
    if (i >= 0) sdc.clocks[i] = clock;
    else sdc.clocks.push(clock);
    return `clock:${name}`;
  });
}

/** set_clock_uncertainty and set_clock_groups. */
function registerClockRelations(tcl: Tcl, env: SdcEnv): void {
  const { sdc, objects } = env;
  tcl.register("set_clock_uncertainty", (argv) => {
    const a = parseArgs(argv, { flags: ["-setup", "-hold"], values: ["-from", "-to", "-rise_from", "-fall_from", "-rise_to", "-fall_to"] });
    if (a.values.size) throw new TclError("set_clock_uncertainty: inter-clock uncertainty (-from / -to) is not supported in Phase 1. Give the uncertainty on the capturing clock: set_clock_uncertainty 0.1 [get_clocks clk].");
    if (a.pos.length < 1) throw new TclError("set_clock_uncertainty: give the uncertainty in ns, as in set_clock_uncertainty 0.1 [get_clocks clk].");
    const v = num("set_clock_uncertainty", "uncertainty", a.pos[0]);
    const both = !a.flags.has("-setup") && !a.flags.has("-hold");
    const entry = (clock: string | null) => ({ clock, ...(both || a.flags.has("-setup") ? { setup: v } : {}), ...(both || a.flags.has("-hold") ? { hold: v } : {}) });
    const objs = a.pos.slice(1).flatMap((p) => objects("set_clock_uncertainty", p, "clock"));
    if (objs.some((o) => o.kind !== "clock")) throw new TclError("set_clock_uncertainty on ports or pins is not supported in Phase 1. Give it on the clock: [get_clocks clk].");
    if (objs.length === 0) sdc.uncertainty.push(entry(null));
    for (const o of objs) sdc.uncertainty.push(entry(o.name));
    return "";
  });

  tcl.register("set_clock_groups", (argv) => {
    const a = parseArgs(argv, { flags: ["-asynchronous", "-logically_exclusive", "-physically_exclusive", "-allow_paths"], values: ["-name", "-comment"], multi: ["-group"] });
    if (a.flags.has("-allow_paths")) throw new TclError("set_clock_groups -allow_paths is not supported in Phase 1. Leave the clocks in one group to time paths between them.");
    if (!a.flags.has("-asynchronous") && !a.flags.has("-logically_exclusive") && !a.flags.has("-physically_exclusive"))
      throw new TclError("set_clock_groups: say how the groups relate: -asynchronous (or -logically_exclusive / -physically_exclusive).");
    const groups = (a.multi.get("-group") ?? []).map((g) =>
      objects("set_clock_groups", g, "clock").map((o) => {
        if (o.kind !== "clock") throw new TclError("set_clock_groups: each -group lists clocks.");
        return o.name;
      }),
    );
    if (groups.length < 1) throw new TclError("set_clock_groups: give at least one -group {clocks}.");
    if (groups.length === 1) {
      const rest = sdc.clocks.map((c) => c.name).filter((n) => !groups[0].includes(n));
      groups.push(rest);
    }
    sdc.clockGroups.push(groups);
    return "";
  });
}

/** set_input_delay / set_output_delay and set_false_path. */
function registerIoConstraints(tcl: Tcl, env: SdcEnv): void {
  const { sdc, ports, objects, portsOf, clockOf } = env;
  const ioDelay = (kind: "input" | "output") => (argv: string[]) => {
    const cmd = argv[0];
    const a = parseArgs(argv, { flags: ["-max", "-min", "-rise", "-fall", "-clock_fall", "-add_delay", "-network_latency_included", "-source_latency_included"], values: ["-clock", "-reference_pin"] });
    if (a.values.has("-reference_pin")) throw new TclError(`${cmd} -reference_pin is not supported in Phase 1. Give the delay against the clock with -clock.`);
    if (!a.values.has("-clock")) throw new TclError(`${cmd}: -clock is missing. Every I/O delay is against a clock in Phase 1 (create a virtual clock with create_clock -name vclk -period P if the port's clock is off-chip). A port that is not timed is declared with set_false_path.`);
    if (a.pos.length < 2) throw new TclError(`${cmd}: give the delay in ns and the ports, as in ${cmd} 1.0 -clock clk [get_ports name].`);
    const v = num(cmd, "delay", a.pos[0]);
    const clock = clockOf(cmd, a.values.get("-clock")!);
    const max = !a.flags.has("-min") || a.flags.has("-max");
    const min = !a.flags.has("-max") || a.flags.has("-min");
    const list = kind === "input" ? sdc.inputDelays : sdc.outputDelays;
    for (const port of portsOf(cmd, a.pos.slice(1))) {
      const pd = ports?.find((p) => p.name === port);
      if (pd && pd.direction !== kind) throw new TclError(`${cmd}: ${port} is an ${pd.direction} port. Use set_${pd.direction}_delay for it.`);
      const clockFall = a.flags.has("-clock_fall");
      let d = list.find((x) => x.port === port && x.clock === clock && x.clockFall === clockFall);
      if (!a.flags.has("-add_delay")) {
        for (let i = list.length - 1; i >= 0; i--) if (list[i].port === port && list[i] !== d) list.splice(i, 1);
      }
      if (!d) {
        d = { port, clock, clockFall };
        list.push(d);
      }
      if (max) d.max = v;
      if (min) d.min = v;
    }
    return "";
  };
  tcl.register("set_input_delay", ioDelay("input"));
  tcl.register("set_output_delay", ioDelay("output"));

  tcl.register("set_false_path", (argv) => {
    const a = parseArgs(argv, { flags: ["-setup", "-hold", "-rise", "-fall"], values: ["-from", "-to", "-comment"], multi: ["-through"] });
    if (a.multi.has("-through")) throw new TclError("set_false_path -through is not supported in Phase 1. Give the false path -from the input port or -to the output port, or between clocks.");
    if (a.flags.has("-rise") || a.flags.has("-fall")) throw new TclError("set_false_path -rise / -fall is not supported in Phase 1. Make the whole path false.");
    const from = a.values.has("-from") ? objects("set_false_path", a.values.get("-from")!, "port") : [];
    const to = a.values.has("-to") ? objects("set_false_path", a.values.get("-to")!, "port") : [];
    if (from.length === 0 && to.length === 0) throw new TclError("set_false_path: give -from and/or -to.");
    const kinds = (os: typeof from) => new Set(os.map((o) => o.kind));
    const fk = kinds(from), tk = kinds(to);
    const portsOnly = (fk.size === 0 || (fk.size === 1 && fk.has("port"))) && (tk.size === 0 || (tk.size === 1 && tk.has("port"))) && (from.length === 0 || to.length === 0);
    const clocksOnly = (fk.size === 0 || (fk.size === 1 && fk.has("clock"))) && (tk.size === 0 || (tk.size === 1 && tk.has("clock")));
    if (!portsOnly && !clocksOnly)
      throw new TclError("set_false_path: Phase 1 takes a false path -from input ports, -to output ports, or between clocks (-from [get_clocks a] -to [get_clocks b]). Split it into those forms.");
    for (const o of from) if (o.kind === "port" && ports?.find((p) => p.name === o.name)?.direction === "output") throw new TclError(`set_false_path -from ${o.name}: that is an output port. Use -to for outputs.`);
    for (const o of to) if (o.kind === "port" && ports?.find((p) => p.name === o.name)?.direction === "input") throw new TclError(`set_false_path -to ${o.name}: that is an input port. Use -from for inputs.`);
    const both = !a.flags.has("-setup") && !a.flags.has("-hold");
    sdc.falsePaths.push({ from: from.map((o) => `${o.kind}:${o.name}`), to: to.map((o) => `${o.kind}:${o.name}`), setup: both || a.flags.has("-setup"), hold: both || a.flags.has("-hold") });
    return "";
  });
}

/** set_driving_cell, set_input_transition, set_load and the design-wide max fanout, capacitance and transition. */
function registerEnvironment(tcl: Tcl, env: SdcEnv): void {
  const { sdc, objects, portsOf } = env;
  tcl.register("set_driving_cell", (argv) => {
    const a = parseArgs(argv, { flags: ["-rise", "-fall", "-max", "-min", "-dont_scale", "-no_design_rule"], values: ["-lib_cell", "-library", "-pin", "-from_pin", "-input_transition_rise", "-input_transition_fall", "-multiply_by"] });
    if (!a.values.has("-lib_cell")) throw new TclError("set_driving_cell: -lib_cell is missing. Name a cell of the library, as in set_driving_cell -lib_cell <buffer> [all_inputs].");
    const cell: SdcDrivingCell = {
      cell: a.values.get("-lib_cell")!,
      ...(a.values.has("-pin") ? { pin: a.values.get("-pin") } : {}),
      ...(a.values.has("-from_pin") ? { fromPin: a.values.get("-from_pin") } : {}),
      inputTransition: {
        rise: a.values.has("-input_transition_rise") ? num("set_driving_cell", "-input_transition_rise", a.values.get("-input_transition_rise")!) : 0,
        fall: a.values.has("-input_transition_fall") ? num("set_driving_cell", "-input_transition_fall", a.values.get("-input_transition_fall")!) : 0,
      },
    };
    for (const p of portsOf("set_driving_cell", a.pos)) sdc.drivingCells[p] = cell;
    return "";
  });
  tcl.register("set_input_transition", (argv) => {
    const a = parseArgs(argv, { flags: ["-rise", "-fall", "-max", "-min"], values: [] });
    if (a.pos.length < 2) throw new TclError("set_input_transition: give the slew in ns and the ports.");
    const v = num("set_input_transition", "transition", a.pos[0]);
    for (const p of portsOf("set_input_transition", a.pos.slice(1))) sdc.inputTransitions[p] = v;
    return "";
  });
  tcl.register("set_load", (argv) => {
    const a = parseArgs(argv, { flags: ["-pin_load", "-wire_load", "-max", "-min", "-rise", "-fall"], values: [] });
    if (a.pos.length < 2) throw new TclError("set_load: give the load in pF and the ports.");
    const v = num("set_load", "load", a.pos[0]);
    for (const o of a.pos.slice(1).flatMap((p) => objects("set_load", p, "port"))) {
      if (o.kind !== "port") throw new TclError("set_load on nets is not supported in Phase 1: wire load comes from the RC model. Give set_load on output ports.");
      sdc.loads[o.name] = v;
    }
    return "";
  });
  const limit = (key: "maxFanout" | "maxCapacitance" | "maxTransition") => (argv: string[]) => {
    const a = parseArgs(argv, { flags: ["-clock_path", "-data_path", "-rise", "-fall"], values: [] });
    if (a.flags.has("-clock_path") || a.flags.has("-data_path")) throw new TclError(`${argv[0]}: separate clock and data limits are not supported in Phase 1. Give one limit for the design.`);
    if (a.pos.length < 1) throw new TclError(`${argv[0]}: give the limit and the design, as in ${argv[0]} 1.5 [current_design].`);
    const v = num(argv[0], "limit", a.pos[0]);
    for (const p of a.pos.slice(1))
      for (const e of parseList(p))
        if (!e.startsWith("design:")) throw new TclError(`${argv[0]}: Phase 1 takes design-wide limits only. Give [current_design] as the object.`);
    const cur = sdc[key];
    sdc[key] = cur === undefined ? v : Math.min(cur, v);
    return "";
  };
  tcl.register("set_max_fanout", limit("maxFanout"));
  tcl.register("set_max_capacitance", limit("maxCapacitance"));
  tcl.register("set_max_transition", limit("maxTransition"));
}

/** Commands outside the Phase 1 envelope: each refused with why and what to do instead. */
function registerRefused(tcl: Tcl): void {
  for (const [cmd, why] of Object.entries(REFUSED)) {
    tcl.register(cmd, () => {
      throw new TclError(`${cmd} is outside the Phase 1 timing envelope. ${why} ${ENVELOPE}`);
    });
  }
}

/** Reads SDC through the Tcl interpreter (variables, expr, loops and procs work as in Tcl). Throws with the line and what to do. */
export function parseSdc(text: string, opts: SdcParseOptions = {}): SdcConstraints {
  const sdc = emptySdc();
  const tcl = new Tcl({ maxSteps: 2_000_000 });
  const env = sdcEnv(sdc, opts);
  registerQueries(tcl, env);
  registerCreateClock(tcl, env);
  registerGeneratedClock(tcl, env);
  registerClockRelations(tcl, env);
  registerIoConstraints(tcl, env);
  registerEnvironment(tcl, env);
  registerRefused(tcl);
  const res = tcl.run(text, { file: "constraints.sdc" });
  if (!res.ok) {
    const unknown = /^invalid command name "([^"]+)"/.exec(res.error);
    const msg = unknown ? `${unknown[1]} is not an SDC command the timer reads. Remove it or use a supported one. ${ENVELOPE}` : res.error;
    throw new Error(`SDC${res.line !== undefined ? ` line ${res.line}` : ""}: ${msg}`);
  }
  return sdc;
}
