"""An optimisation loop: the Miller op-amp's compensation capacitor CC sized for the highest
unity-gain frequency that keeps a phase margin of at least 60°.

    python optimise_compensation.py [--target-pm 60]

Each step writes CC into a copy of the project (`latchworks.Project.set_value`) and simulates it;
a bisection on log(CC) finds the smallest CC that meets the margin, since the margin grows with
CC and the UGF falls with it.
"""

from __future__ import annotations

import argparse
import math
import shutil
import sys
import tempfile
from pathlib import Path

import latchworks as lw

HERE = Path(__file__).resolve().parent


def measure(project: lw.Project, cc: float) -> tuple[float, float]:
    project.set_value("CC", cc)
    cell = lw.sim(project.folder).cell
    return cell.measured("Phase margin"), cell.measured("Unity-gain frequency")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--target-pm", type=float, default=60.0)
    ap.add_argument("--steps", type=int, default=8)
    a = ap.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        p = lw.Project(shutil.copytree(HERE / "projects" / "miller_opamp", Path(tmp) / "miller_opamp"))
        lo, hi = 0.05e-12, 5e-12
        pm_lo, _ = measure(p, lo)
        pm_hi, _ = measure(p, hi)
        print(f"CC {lo * 1e12:.3g} pF: PM {pm_lo:.1f}°   CC {hi * 1e12:.3g} pF: PM {pm_hi:.1f}°")
        if pm_hi < a.target_pm:
            print(f"Even {hi * 1e12:.3g} pF leaves the margin under {a.target_pm}°. Widen the range.")
            return 1
        if pm_lo >= a.target_pm:
            hi = lo
        for step in range(a.steps):
            if hi == lo:
                break
            mid = math.sqrt(lo * hi)
            pm, ugf = measure(p, mid)
            print(f"step {step + 1}: CC {mid * 1e12:.3f} pF  PM {pm:.1f}°  UGF {ugf / 1e6:.2f} MHz")
            if pm >= a.target_pm:
                hi = mid
            else:
                lo = mid
        pm, ugf = measure(p, hi)
        print(f"CC = {hi * 1e12:.3f} pF: PM {pm:.1f}°, UGF {ugf / 1e6:.2f} MHz")
        return 0 if pm >= a.target_pm else 1


if __name__ == "__main__":
    sys.exit(main())
