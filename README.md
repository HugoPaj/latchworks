<img src="assets/icon.svg" width="64" height="64" alt="">

# Latchworks

A beginner-friendly IC design app for open-source PDKs: draw a transistor-level
circuit, see the waveforms. Its own UI, with proven open-source engines running
invisibly underneath. No Docker, no Linux desktop, no terminal.

**Status:** research done, engine spike passing on Windows, macOS and Linux for all
three target PDKs. The app UI is not built yet.

- [Phase 0 research report](docs/phase0-research.md)
- [PDK package format](docs/pdk-package-format.md), with SKY130 as the worked example
- [Phase 2 plan](docs/phase2-plan.md) (screens and architecture, awaiting approval)

## Engine spike

One PDK-agnostic circuit file ([`examples/nand2.circuit.json`](examples/nand2.circuit.json))
is netlisted and simulated by native ngspice 47 with each PDK package. Only the
package differs. [`test/nand2.test.ts`](test/nand2.test.ts) checks the waveform: full
swing, low only while A and B are both high, truth table in every phase, glitches at
10 ns and 30 ns and nowhere else.

Results from GitHub Actions (Windows Server 2025, Ubuntu 24.04, macOS on Apple silicon):

| PDK | VDD | Windows | Linux | macOS | tpHL | tpLH | Run time (Win / Linux / macOS) |
|---|---|---|---|---|---|---|---|
| SKY130 | 1.8 V | pass | pass | pass | 43.2 ps | 28.9 ps | 23.7 s / 9.9 s / 14.7 s |
| GF180MCU | 3.3 V | pass | pass | pass | 60.0 ps | 39.7 ps | 0.26 s / 0.38 s / 0.08 s |
| IHP SG13G2 | 1.2 V | pass | pass | pass | 56.8 ps | 29.9 ps | 0.78 s / 0.69 s / 0.25 s |

Linux and macOS agree to all six printed digits. Windows differs from them by less
than 0.01 % on SKY130 and GF180MCU (for example 43.1655 ps against 43.1684 ps) and is
identical on IHP.

Two things the numbers show:

- **The glitches at 10 ns and 30 ns are narrow but deep.** A finishes rising exactly
  as B starts falling, so both inputs are high for about 100 ps and Y drops almost to
  ground for about 100 ps before recovering. That follows from the stimulus as
  specified; the test asserts the pulse is under 0.3 ns wide and occurs only there.
- **SKY130 is slow to load** (10 to 24 s for this tiny circuit, nearly all of it
  ngspice reading the model library). It needs a trimmed model set before "re-run on
  every edit" is pleasant. GF180MCU and IHP are already interactive.

### Run it

Needs Node 24 or newer. Linux also needs a C toolchain, bison, flex and the LLVM 18
runtime (`libllvm18`); macOS needs `brew install ngspice`; Windows needs 7-Zip and
MinGW gcc on the PATH (only to build the IHP plug-in).

```
npm test              # unit tests, no simulator needed
npm run setup         # ngspice + model files + plug-ins, all checksum-pinned
npm run test:engine   # the NAND2 waveform test on every PDK package
```

Everything is installed under `~/.cache/latchworks` (override with `LATCHWORKS_CACHE`).

### Layout

```
core/      circuit model, netlister, ngspice runner, raw-file reader, measurements
pdks/      one folder per PDK package
tools/     setup: pinned downloads and plug-in builds
test/      unit tests and the engine test
docs/      reports and plans
```
