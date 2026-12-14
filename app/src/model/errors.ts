// Turns simulator output into a sentence a beginner can act on. The raw log stays behind "Details".

export interface Friendly {
  title: string;
  hint: string;
}

const RULES: { test: RegExp; make: (m: RegExpExecArray) => Friendly }[] = [
  {
    // Before the model rule: an XSPICE model whose code models did not load also ends in "unable to find definition of model".
    test: /unknown model type (d_\w+|adc_bridge|dac_bridge)/i,
    make: () => ({
      title: "This ngspice did not load XSPICE's digital code models",
      hint: "A block is simulated with a hardened macro's XSPICE view, which needs ngspice's digital.cm. Reinstall Latchworks (in a source checkout, remove the ngspice folder from the engines cache and run npm run setup), or point LATCHWORKS_NGSPICE at an ngspice installed with its code models.",
    }),
  },
  {
    test: /could not find a valid modelname|no model.*found for|Unable to find definition of model/i,
    make: () => ({
      title: "A transistor has a size the PDK has no model for",
      hint: "Some width and length combinations are not characterised. Try a common size (for example the default) or a longer channel.",
    }),
  },
  {
    test: /unknown subckt: (\S+)/i,
    make: (m) => ({ title: `The simulator does not know the part "${m[1]}"`, hint: "The PDK's model files may be incomplete. Reinstalling the PDK usually fixes this." }),
  },
  {
    test: /singular matrix|matrix is singular/i,
    make: () => ({
      title: "The circuit has a node whose voltage cannot be determined",
      hint: "This usually means a floating node or two voltage sources fighting each other. Check that every net has a path to ground.",
    }),
  },
  {
    // Stalled on a source the phase-noise run injected (core/device-noise.ts names them pn…_).
    test: /timestep too small.*trouble with node "?(?:[^"\s]*\.)?v?pn(?:b|c|d|f|fb|g|ia|ib|ibr|ic|ig[a-z]?|il[a-z]?|rb|rg|s|sb|sc|u|w|wb|wc)?_/i,
    make: () => ({
      title: "The simulator could not follow the injected noise",
      hint: "Lower the Noise scale in the phase-noise settings, 1 at most after layout.",
    }),
  },
  {
    test: /timestep too small/i,
    make: () => ({
      title: "The simulator could not make progress",
      hint: "The circuit may be switching too abruptly. Try slower rise and fall times on the sources, or a shorter simulation.",
    }),
  },
  {
    test: /no such file|could not open|cannot open|can't open/i,
    make: () => ({ title: "A model file is missing", hint: "The PDK installation looks incomplete. Reinstall the PDK from the project settings." }),
  },
  {
    test: /osdi.*(fail|error|not)|unknown device type|psp103va/i,
    make: () => ({ title: "A simulator plug-in could not be loaded", hint: "This PDK needs a plug-in that is missing for your computer. Reinstall the PDK." }),
  },
  {
    test: /no dc path to ground|no DC value/i,
    make: () => ({ title: "A net has no DC path to ground", hint: "Every net needs a route to ground through a transistor or source. Look for nets that only connect to gates." }),
  },
];

export function friendlyError(message: string, log: string): Friendly {
  for (const rule of RULES) {
    const m = rule.test.exec(log) ?? rule.test.exec(message);
    if (m) return rule.make(m);
  }
  if (/Could not start|not installed|not found/i.test(message)) {
    return { title: "The simulator could not be started", hint: "Reinstalling Latchworks should fix this. The details below say what was missing." };
  }
  return { title: "The simulation did not finish", hint: "Open Details to see what the simulator reported." };
}
