# Xyce harmonic balance outputs

Captured from Xyce's own regression suite (https://github.com/Xyce/Xyce_Regression,
commit of 2026-11, `OutputData/HB/` and `Netlists/HB/`), the gold-standard files a real Xyce
writes for these netlists:

- `gilbert_cell_hb.cir` and its `.HB.FD.prn`: a driven single-tone `.HB 1e4` with
  `.PRINT HB v(6,2) v(15,10) v(5,3)`. `V5 15 10 ... sin(0 .05V 1e4 0 0)` puts a 50 mV peak tone
  on `v(15,10)`: the table holds it as X(±1e4) = ±0.025j (two-sided Fourier coefficients).
- `lcosc.cir` and its `.HB.TD.prn`: autonomous (oscillator) HB, `.OPTIONS HBINT numfreq=10
  hbosc=1 refnode="V(1)"`, in Xyce's nightly regression runs.

`test/harmonic-balance.test.ts` reads them with `parseXyceHbFd` / `parseXyceHbTd`.
