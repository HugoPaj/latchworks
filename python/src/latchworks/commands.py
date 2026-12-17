"""Typed wrappers over the CLI's common commands: check, sim, verify, signoff and export.

Each returns the CLI's JSON as a dataclass with the fields scripts read most, keeping the whole
reply in `.data`; anything else the CLI does is `latchworks.run("<command>", ...)`.
"""

from __future__ import annotations

import os
import tempfile
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Sequence

from ._cli import CliRun, run
from .raw import Plot, read_raw

def _project(p: str | os.PathLike[str]) -> str:
    return os.fspath(Path(p).resolve())


# ---------- check ----------


@dataclass
class Issue:
    id: str
    severity: str
    title: str
    fix: str


@dataclass
class CheckResult:
    ok: bool
    errors: int
    warnings: int
    #: Each cell's issues, by cell name.
    issues: dict[str, list[Issue]]
    data: dict[str, Any] = field(repr=False)


def check(project: str | os.PathLike[str], *, cell: str | None = None) -> CheckResult:
    """The schematic checks (`latchworks cli check`); `ok` is false when any error was found."""
    r = run("check", _project(project), cell=cell)
    d = r.data
    issues = {c["cell"]: [Issue(i.get("id", ""), i.get("severity", ""), i.get("title", ""), i.get("fix", "")) for i in c.get("issues", [])] for c in d.get("cells", [])}
    return CheckResult(ok=bool(d.get("ok")), errors=int(d.get("errors", 0)), warnings=int(d.get("warnings", 0)), issues=issues, data=d)


# ---------- sim ----------


@dataclass
class Measurement:
    """A spec measured on a run: its value, limits and whether it passed (None: no limits)."""

    id: str
    name: str
    unit: str
    value: float | None
    limits: dict[str, float]
    passed: bool | None


@dataclass
class CellRun:
    cell: str
    ok: bool
    #: The run's figures: each operating-point voltage and current, gains, margins, ...
    figures: dict[str, float]
    measurements: dict[str, Measurement]
    warnings: list[str]
    #: The plots of the run (`raw=True`), as NumPy arrays.
    plots: list[Plot]
    raw_file: str | None
    error: str | None = None

    def measured(self, name_or_id: str) -> float | None:
        """A spec's value by its id (`m1`) or name (`Phase margin`)."""
        m = self.measurements.get(name_or_id) or next((m for m in self.measurements.values() if m.name.lower() == name_or_id.lower()), None)
        return None if m is None else m.value

    def plot(self, name: str) -> Plot:
        """The run's plot whose name contains `name` (`AC`, `Transient`, `Operating`), case-blind."""
        for p in self.plots:
            if name.lower() in p.name.lower():
                return p
        raise KeyError(f"No plot named like {name!r}; the run has {', '.join(p.name for p in self.plots) or 'none (run with raw=True)'}.")


@dataclass
class SimResult:
    ok: bool
    engine: str
    corner: str
    versions: dict[str, Any]
    cells: list[CellRun]
    data: dict[str, Any] = field(repr=False)

    def __getitem__(self, cell: str) -> CellRun:
        for c in self.cells:
            if c.cell == cell:
                return c
        raise KeyError(f"No cell {cell!r} in this run; it has {', '.join(c.cell for c in self.cells)}.")

    @property
    def cell(self) -> CellRun:
        """The run's only (or first) cell."""
        return self.cells[0]


def _measurement(mid: str, m: dict[str, Any]) -> Measurement:
    v = m.get("value")
    return Measurement(id=mid, name=m.get("name", mid), unit=m.get("unit", ""), value=None if v is None else float(v), limits=dict(m.get("limits") or {}), passed=m.get("pass"))


def sim(
    project: str | os.PathLike[str],
    *,
    cell: str | None = None,
    corner: str | None = None,
    engine: str | None = None,
    post_layout: bool = False,
    pex: str | None = None,
    raw: bool | str | os.PathLike[str] = False,
    timeout: float | None = None,
) -> SimResult:
    """Simulates the project's cells (`latchworks cli sim`). `raw=True` reads each run's plots
    back as NumPy arrays (`CellRun.plots`), from a temporary folder; a folder keeps the files."""
    keep = raw not in (True, False)
    tmp = tempfile.TemporaryDirectory(prefix="latchworks-raw-") if raw is True else None
    raw_dir = os.fspath(raw) if keep else (tmp.name if tmp else None)
    try:
        r = run("sim", _project(project), cell=cell, corner=corner, engine=engine, post_layout=post_layout, pex=pex, raw=raw_dir, timeout=timeout)
        d = r.data
        cells = []
        for c in d.get("cells", []):
            plots = read_raw(c["raw"]) if raw_dir and c.get("raw") and Path(c["raw"]).is_file() else []
            cells.append(
                CellRun(
                    cell=c.get("cell", ""),
                    ok=bool(c.get("ok")),
                    figures={k: float(v) for k, v in (c.get("figures") or {}).items() if isinstance(v, (int, float))},
                    measurements={k: _measurement(k, m) for k, m in (c.get("measurements") or {}).items()},
                    warnings=list(c.get("warnings") or []),
                    plots=plots,
                    raw_file=c.get("raw") if keep else None,
                    error=c.get("error") or c.get("message"),
                )
            )
        return SimResult(ok=bool(d.get("ok")), engine=d.get("engine", ""), corner=d.get("corner", ""), versions=d.get("versions", {}), cells=cells, data=d)
    finally:
        if tmp:
            tmp.cleanup()


# ---------- verify ----------


@dataclass
class SpecRow:
    """A spec over every corner, temperature and supply of the test bench's matrix."""

    id: str
    name: str
    unit: str
    min: float | None
    typ: float | None
    max: float | None
    limits: dict[str, float]
    status: str
    worst: str | None
    cpk: float | None


@dataclass
class CellVerdict:
    cell: str
    testbench: str
    verdict: str
    runs: int
    yield_pct: float | None
    rows: list[SpecRow]

    @property
    def ok(self) -> bool:
        return all(r.status == "pass" for r in self.rows)


@dataclass
class VerifyResult:
    ok: bool
    cells: list[CellVerdict]
    versions: dict[str, Any]
    data: dict[str, Any] = field(repr=False)


def _f(v: Any) -> float | None:
    return None if v is None else float(v)


def verify(project: str | os.PathLike[str], *, cell: str | None = None, testbench: str | None = None, engine: str | None = None, timeout: float | None = None) -> VerifyResult:
    """The spec gate over corners, temperatures and supplies (`latchworks cli verify`)."""
    r = run("verify", _project(project), cell=cell, testbench=testbench, engine=engine, timeout=timeout)
    d = r.data
    cells = [
        CellVerdict(
            cell=c.get("cell", ""),
            testbench=c.get("testbench", ""),
            verdict=c.get("verdict", ""),
            runs=int(c.get("runs", 0)),
            yield_pct=_f(c.get("yield")),
            rows=[SpecRow(x.get("id", ""), x.get("name", ""), x.get("unit", ""), _f(x.get("min")), _f(x.get("typ")), _f(x.get("max")), dict(x.get("limits") or {}), x.get("status", ""), x.get("worst"), _f(x.get("cpk"))) for x in c.get("rows", [])],
        )
        for c in d.get("cells", [])
    ]
    return VerifyResult(ok=bool(d.get("ok")), cells=cells, versions=d.get("versions", {}), data=d)


# ---------- signoff ----------


@dataclass
class DeckReport:
    check: str
    title: str
    status: str
    clean: bool
    summary: str
    findings: list[dict[str, Any]]


@dataclass
class CellSignoff:
    cell: str
    builtin_drc: int
    builtin_lvs_clean: bool
    reports: list[DeckReport]
    note: str | None

    @property
    def clean(self) -> bool:
        return self.builtin_drc == 0 and self.builtin_lvs_clean and all(r.clean for r in self.reports)


@dataclass
class SignoffResult:
    ok: bool
    cells: list[CellSignoff]
    versions: dict[str, Any]
    data: dict[str, Any] = field(repr=False)


def signoff(
    project: str | os.PathLike[str],
    *,
    cell: str | None = None,
    checks: Sequence[str] | None = None,
    macro: str | None = None,
    fill: bool = False,
    die: float | None = None,
    timeout_minutes: float | None = None,
    cache: bool = True,
    timeout: float | None = None,
) -> SignoffResult:
    """The foundry decks on the cell's layout (`latchworks cli signoff`): `checks` such as
    `["drc-magic", "lvs-netgen"]`, else every deck the package has."""
    r = _signoff_run(project, cell, checks, macro, fill, die, timeout_minutes, cache, timeout)
    d = r.data
    cells = []
    for c in d.get("cells", []):
        b = c.get("builtin") or {}
        cells.append(
            CellSignoff(
                cell=c.get("cell", ""),
                builtin_drc=int(b.get("drc", 0)),
                builtin_lvs_clean=bool(b.get("lvs", True)),
                reports=[DeckReport(x.get("check", ""), x.get("title", ""), x.get("status", ""), bool(x.get("clean")), x.get("summary", ""), list(x.get("findings") or [])) for x in c.get("reports", [])],
                note=c.get("note"),
            )
        )
    return SignoffResult(ok=bool(d.get("ok")), cells=cells, versions=d.get("versions", {}), data=d)


def _signoff_run(project: Any, cell: Any, checks: Any, macro: Any, fill: bool, die: Any, minutes: Any, cache: bool, timeout: Any) -> CliRun:
    flags: dict[str, Any] = {"cell": cell, "check": list(checks) if checks else None, "macro": macro, "fill": fill, "die": die, "no_cache": not cache}
    if minutes is not None:
        # --timeout is the CLI's per-deck limit in minutes; `timeout` here is this call's, in seconds.
        flags["timeout"] = minutes
    return run("signoff", _project(project), timeout=timeout, flags=flags)


# ---------- export ----------


@dataclass
class ExportResult:
    ok: bool
    format: str
    out: str
    files: list[str]
    data: dict[str, Any] = field(repr=False)


def export(project: str | os.PathLike[str], format: str, out: str | os.PathLike[str], *, cell: str | None = None, **flags: Any) -> ExportResult:
    """Writes the design in another tool's format (`latchworks cli export --format …`): spice,
    xschem, cace, gds, oasis, lef, lib, lyp, librelane or tapeout. Other flags as keywords
    (`shuttle="tt"`, `unpack=True`)."""
    out_dir = Path(out).resolve()
    r = run("export", _project(project), format=format, out=os.fspath(out_dir), cell=cell, **flags)
    d = r.data if isinstance(r.data, dict) else {"result": r.data}
    files = [os.fspath(p) for p in sorted(out_dir.rglob("*")) if p.is_file()] if out_dir.is_dir() else []
    return ExportResult(ok=r.exit_code == 0 and d.get("ok", True) is not False, format=format, out=os.fspath(out_dir), files=files, data=d)


# ---------- the rest ----------


def new(project: str | os.PathLike[str], *, pdk: str, name: str | None = None) -> CliRun:
    """Starts a project (`latchworks cli new`): the PDK's default corner and one empty cell."""
    return run("new", _project(project), pdk=pdk, name=name)


@dataclass
class PdkInfo:
    id: str
    installed: bool
    file: str
    data_dir: str
    corners: list[str]
    data: dict[str, Any] = field(repr=False)


def pdk(pdk_id: str) -> PdkInfo:
    """A PDK package as installed (`latchworks cli pdk check`), with its corners read from it."""
    import json

    r = run("pdk", "check", pdk_id)
    d = r.data
    corners: list[str] = []
    try:
        with open(d["file"], encoding="utf-8") as f:
            corners = list(json.load(f)["simulator"]["ngspice"]["corners"])
    except (OSError, KeyError, ValueError):
        pass
    return PdkInfo(id=d.get("id", pdk_id), installed=bool(d.get("installed")), file=d.get("file", ""), data_dir=d.get("dataDir", ""), corners=corners, data=d)
