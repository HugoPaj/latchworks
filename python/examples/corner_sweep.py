"""A corner sweep: the Miller op-amp simulated at every process corner of its PDK, each spec
tabulated, and the loop gain's magnitude read from the run's own plot as a NumPy array.

    python corner_sweep.py [project] [--csv out.csv]

`latchworks.verify` does corners, temperatures and supplies in one call; this loop shows how to
take any one run apart.
"""

from __future__ import annotations

import argparse
import csv
import shutil
import sys
import tempfile
from pathlib import Path

import numpy as np

import latchworks as lw

HERE = Path(__file__).resolve().parent


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("project", nargs="?", help="a project folder (default: a copy of projects/miller_opamp)")
    ap.add_argument("--csv", help="write the table here")
    a = ap.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        project = Path(a.project) if a.project else Path(shutil.copytree(HERE / "projects" / "miller_opamp", Path(tmp) / "miller_opamp"))
        pdk = lw.pdk(lw.Project(project).pdk)
        print(f"{pdk.id}: corners {', '.join(pdk.corners)}")
        rows = []
        failed = False
        for corner in pdk.corners:
            r = lw.sim(project, corner=corner, raw=True)
            cell = r.cell
            row = {"corner": corner}
            for m in cell.measurements.values():
                row[f"{m.name} ({m.unit})"] = m.value
                failed |= m.passed is False
            stb = next((p for p in cell.plots if "Stability" in p.name), None)
            if stb is not None:
                gain_db = 20 * np.log10(np.abs(stb["loop_gain"]))
                row["gain at lowest f (dB)"] = float(gain_db[0])
            rows.append(row)
            print(f"  {corner:>4}: " + ", ".join(f"{k} {v:.4g}" for k, v in row.items() if k != "corner" and v is not None))
        if a.csv:
            with open(a.csv, "w", newline="") as f:
                w = csv.DictWriter(f, fieldnames=list(rows[0]))
                w.writeheader()
                w.writerows(rows)
            print(f"Wrote {a.csv}")
        print("Every spec passes at every corner." if not failed else "A spec fails at some corner.")
        return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
