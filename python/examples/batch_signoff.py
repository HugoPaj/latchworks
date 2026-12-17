"""A batch sign-off: every project in a folder checked, then its layout through the foundry's
decks (generated from the schematic when it has none saved), with one line per cell.

    python batch_signoff.py [folder] [--check drc-klayout,lvs-netgen]

Exit 1 when any cell is not clean, as `latchworks cli signoff` does, so it can gate a CI job.
"""

from __future__ import annotations

import argparse
import shutil
import sys
import tempfile
from pathlib import Path

import latchworks as lw

HERE = Path(__file__).resolve().parent


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("folder", nargs="?", help="a folder of project folders (default: a copy of projects/ring_vco)")
    ap.add_argument("--check", help="the decks, comma-separated (default: every deck of the package)")
    a = ap.parse_args()
    with tempfile.TemporaryDirectory() as tmp:
        if a.folder:
            folder = Path(a.folder)
        else:
            folder = Path(tmp)
            shutil.copytree(HERE / "projects" / "ring_vco", folder / "ring_vco")
        projects = sorted(p.parent for p in folder.glob("*/project.json"))
        if not projects:
            print(f"No project folders in {folder}.")
            return 2
        dirty = 0
        for project in projects:
            c = lw.check(project)
            if not c.ok:
                print(f"{project.name}: {c.errors} check error(s); fix them first.")
                dirty += 1
                continue
            r = lw.signoff(project, checks=a.check.split(",") if a.check else None)
            for cell in r.cells:
                decks = "; ".join(f"{d.check} {'clean' if d.clean else d.status if d.status != 'ran' else f'{len(d.findings)} finding(s)'}" for d in cell.reports)
                print(f"{project.name}/{cell.cell}: built-in DRC {cell.builtin_drc}, LVS {'clean' if cell.builtin_lvs_clean else 'not clean'}; {decks}")
                dirty += not cell.clean
        print("All clean." if not dirty else f"{dirty} not clean.")
        return 1 if dirty else 0


if __name__ == "__main__":
    sys.exit(main())
