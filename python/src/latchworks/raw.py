"""SPICE raw files as NumPy arrays: ngspice's and Xyce's, binary and ASCII, real and complex.

    plots = read_raw("out.raw")
    ac = plots[0]
    f, vout = ac.x, ac["v(out)"]        # complex arrays for an AC plot

A file may hold several plots (one per analysis). Variable names are matched without regard to
case, as ngspice writes them in lower case.
"""

from __future__ import annotations

import os
import re
from dataclasses import dataclass, field
from typing import Iterator

import numpy as np

__all__ = ["Plot", "Variable", "read_raw", "parse_raw"]


@dataclass
class Variable:
    name: str
    type: str


@dataclass
class Plot:
    """One analysis: its variables and their values, the first variable being the x axis."""

    title: str
    name: str
    variables: list[Variable]
    data: dict[str, np.ndarray] = field(repr=False)
    complex: bool = False
    #: The file ended before ngspice wrote this plot's point count (a run that was stopped).
    partial: bool = False

    @property
    def names(self) -> list[str]:
        return [v.name for v in self.variables]

    @property
    def points(self) -> int:
        return len(next(iter(self.data.values()))) if self.data else 0

    @property
    def x(self) -> np.ndarray:
        """The sweep variable: time, frequency or the swept source; real for an AC plot."""
        x = self.data[self.variables[0].name]
        return x.real if self.complex else x

    def __getitem__(self, name: str) -> np.ndarray:
        key = name.lower()
        for k, v in self.data.items():
            if k.lower() == key:
                return v
        raise KeyError(f"{name} is not in the plot \"{self.name}\". It has: {', '.join(self.names)}")

    def __contains__(self, name: object) -> bool:
        return isinstance(name, str) and any(k.lower() == name.lower() for k in self.data)

    def __iter__(self) -> Iterator[str]:
        return iter(self.names)


def _field(lines: list[str], key: str) -> str:
    for line in lines:
        if line.lower().startswith(key.lower() + ":"):
            return line.split(":", 1)[1].strip()
    return ""


_HEADER_END = re.compile(rb"^(Binary|Values):[ \t]*\r?\n", re.M)


def parse_raw(buf: bytes) -> list[Plot]:
    """Every plot in a raw file held in memory."""
    plots: list[Plot] = []
    pos = 0
    while pos < len(buf):
        # Skip blank lines between plots.
        while pos < len(buf) and buf[pos : pos + 1] in (b"\n", b"\r", b" ", b"\t"):
            pos += 1
        if pos >= len(buf):
            break
        m = _HEADER_END.search(buf, pos)
        if not m:
            raise ValueError("Not a SPICE raw file: no Binary: or Values: section.")
        header = buf[pos : m.start()].decode("latin-1").splitlines()
        kind = m.group(1).decode()
        flags = _field(header, "Flags").lower()
        is_complex = "complex" in flags
        if not is_complex and "real" not in flags:
            raise ValueError(f"Unsupported raw file flags: {flags or '(none)'}")
        n_vars = int(_field(header, "No. Variables"))
        declared = int(_field(header, "No. Points") or 0)
        start = next((i for i, l in enumerate(header) if l.lower().startswith("variables:")), None)
        if start is None or n_vars <= 0:
            raise ValueError("Bad raw file header: no variables.")
        variables: list[Variable] = []
        # The first variable may share the "Variables:" line (some writers put it there).
        rows = header[start + 1 : start + 1 + n_vars]
        for row in rows:
            parts = row.split()
            variables.append(Variable(parts[1], parts[2] if len(parts) > 2 else ""))
        body = m.end()
        if kind == "Binary":
            width = 16 if is_complex else 8
            row_bytes = n_vars * width
            available = (len(buf) - body) // row_bytes
            partial = declared == 0
            n = available if partial else min(declared, available)
            arr = np.frombuffer(buf, dtype="<f8", count=n * n_vars * (2 if is_complex else 1), offset=body)
            if is_complex:
                c = arr.reshape(n, n_vars, 2)
                values = c[..., 0] + 1j * c[..., 1]
            else:
                values = arr.reshape(n, n_vars)
            # A plot ngspice had not finished is the file's last: what is left is part of a point.
            pos = len(buf) if partial else body + n * row_bytes
        else:
            values, pos, n = _ascii_values(buf, body, n_vars, declared, is_complex)
            partial = declared == 0
        data = {v.name: np.array(values[:, i]) for i, v in enumerate(variables)}
        plots.append(Plot(title=_field(header, "Title"), name=_field(header, "Plotname"), variables=variables, data=data, complex=is_complex, partial=partial))
    return plots


def _number(tok: str, is_complex: bool) -> complex | float:
    if is_complex:
        re_, _, im = tok.partition(",")
        return complex(float(re_), float(im or 0.0))
    return float(tok)


def _ascii_values(buf: bytes, body: int, n_vars: int, declared: int, is_complex: bool) -> tuple[np.ndarray, int, int]:
    """The `Values:` section: each point is its index then one value per variable, a complex
    value as `re,im`; returns the values, where the next plot starts, and the point count."""
    text = buf[body:].decode("latin-1")
    lines = text.splitlines(keepends=True)
    rows: list[list[complex | float]] = []
    current: list[complex | float] = []
    consumed = 0
    for line in lines:
        stripped = line.strip()
        if not stripped:
            consumed += len(line)
            if not current and declared and len(rows) >= declared:
                break
            continue
        if re.match(r"^[A-Za-z][A-Za-z. ]*:", stripped):
            break  # the next plot's header
        toks = stripped.split()
        if not current:
            # A new point: its index, then (on the same line) the first value.
            toks = toks[1:]
        current.extend(_number(t, is_complex) for t in toks)
        consumed += len(line)
        if len(current) >= n_vars:
            rows.append(current[:n_vars])
            current = []
            if declared and len(rows) >= declared:
                break
    dtype = complex if is_complex else float
    arr = np.array(rows, dtype=dtype).reshape(len(rows), n_vars)
    return arr, body + len(text[:consumed].encode("latin-1")), len(rows)


def read_raw(path: str | os.PathLike[str]) -> list[Plot]:
    """Every plot in a raw file on disk (`latchworks.sim(..., raw=True)` writes one per cell)."""
    with open(path, "rb") as f:
        return parse_raw(f.read())
