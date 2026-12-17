"""A project folder's files, for scripts that change a value before a run (an optimisation loop,
a sweep the test bench does not have). The format is docs/compatibility.md's: project.json names
the cells, each `cells/<name>.cell.json` holds its parts. Edit a copy (`Project.copy`) when the
app has the project open; the app reloads a folder that changes under it.
"""

from __future__ import annotations

import json
import os
import shutil
from pathlib import Path
from typing import Any


class Project:
    def __init__(self, folder: str | os.PathLike[str]):
        self.folder = Path(folder).resolve()
        f = self.folder / "project.json"
        if not f.is_file():
            raise FileNotFoundError(f"{self.folder} has no project.json. Start one with latchworks.new(folder, pdk=...).")
        self.meta: dict[str, Any] = json.loads(f.read_text(encoding="utf-8"))

    @property
    def pdk(self) -> str:
        return self.meta["pdk"]["id"]

    @property
    def cells(self) -> list[str]:
        return [c["name"] for c in self.meta.get("cells", [])]

    def copy(self, to: str | os.PathLike[str]) -> "Project":
        """A copy of the project's files (not its local run history) in `to`."""
        dest = Path(to).resolve()
        shutil.copytree(self.folder, dest, ignore=shutil.ignore_patterns(".latchworks"), dirs_exist_ok=True)
        return Project(dest)

    def _cell_file(self, cell: str | None) -> Path:
        entries = self.meta.get("cells", [])
        entry = next((c for c in entries if cell is None or c["name"] == cell), None)
        if entry is None:
            raise KeyError(f"No cell {cell!r}; the project has {', '.join(self.cells)}.")
        return self.folder / entry["file"]

    def cell(self, cell: str | None = None) -> dict[str, Any]:
        """A cell's file as JSON (the first cell when none is named)."""
        return json.loads(self._cell_file(cell).read_text(encoding="utf-8"))

    def _edit(self, cell: str | None, part: str, change: Any) -> None:
        f = self._cell_file(cell)
        data = json.loads(f.read_text(encoding="utf-8"))
        hit = next((p for p in data.get("parts", []) if p.get("name") == part), None)
        if hit is None:
            names = [p.get("name") for p in data.get("parts", []) if p.get("name")]
            raise KeyError(f"No part {part!r} in {f.name}; its parts are {', '.join(names)}.")
        change(hit)
        f.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")

    def set_value(self, part: str, value: float | str, *, cell: str | None = None) -> None:
        """An ideal part's value (a resistor's ohms, a capacitor's farads)."""
        self._edit(cell, part, lambda p: p.__setitem__("value", value))

    def set_param(self, part: str, key: str, value: float | str, *, cell: str | None = None) -> None:
        """A PDK device's parameter (`w`, `l`, `nf`, `m`), in the package's units (µm for w and l)."""
        self._edit(cell, part, lambda p: p.setdefault("params", {}).__setitem__(key, value))

    def param(self, part: str, key: str = "value", *, cell: str | None = None) -> Any:
        p = next((p for p in self.cell(cell).get("parts", []) if p.get("name") == part), None)
        if p is None:
            raise KeyError(f"No part {part!r}.")
        return p.get(key) if key == "value" else p.get("params", {}).get(key)
