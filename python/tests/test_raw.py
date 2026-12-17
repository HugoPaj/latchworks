"""The raw reader on files written as ngspice and Xyce write them: binary and ASCII, real and
complex, several plots in one file, a plot ngspice had not finished."""

import struct
from pathlib import Path

import numpy as np
import pytest

from latchworks.raw import parse_raw, read_raw


def header(name, variables, points, complex_=False, kind="Binary"):
    lines = [
        "Title: test circuit",
        "Date: Thu Dec 17 12:00:00 2026",
        f"Plotname: {name}",
        f"Flags: {'complex' if complex_ else 'real'}",
        f"No. Variables: {len(variables)}",
        f"No. Points: {points}",
        "Variables:",
        *[f"\t{i}\t{n}\t{t}" for i, (n, t) in enumerate(variables)],
        f"{kind}:",
    ]
    return ("\n".join(lines) + "\n").encode()


def binary_real(name, variables, rows, points=None):
    body = b"".join(struct.pack("<" + "d" * len(r), *r) for r in rows)
    return header(name, variables, len(rows) if points is None else points) + body


def binary_complex(name, variables, rows):
    body = b"".join(struct.pack("<" + "d" * (2 * len(r)), *[x for c in r for x in (c.real, c.imag)]) for r in rows)
    return header(name, variables, len(rows), True) + body


TRAN = [("time", "time"), ("v(out)", "voltage"), ("i(v1)", "current")]
AC = [("frequency", "frequency"), ("v(out)", "voltage")]


def test_binary_real_and_complex_plots_in_one_file():
    t = np.linspace(0, 1e-6, 11)
    tran = binary_real("Transient Analysis", TRAN, [(x, np.sin(x * 1e6), -x) for x in t])
    f = [1e3, 1e4, 1e5]
    h = [1 / (1 + 1j * x / 1e4) for x in f]
    ac = binary_complex("AC Analysis", AC, [(complex(x, 0), y) for x, y in zip(f, h)])
    plots = parse_raw(tran + ac)
    assert [p.name for p in plots] == ["Transient Analysis", "AC Analysis"]
    p, q = plots
    assert not p.complex and p.points == 11
    assert np.allclose(p.x, t) and np.allclose(p["V(OUT)"], np.sin(t * 1e6))
    assert "i(v1)" in p and "i(v2)" not in p
    assert q.complex and q.x.dtype == np.float64
    assert np.allclose(q.x, f)
    assert np.allclose(q["v(out)"], h)
    assert abs(20 * np.log10(abs(q["v(out)"][1])) + 3.0103) < 1e-3


def test_a_plot_ngspice_had_not_finished_reads_what_is_there():
    rows = [(0.0, 1.0, 0.0), (1e-9, 1.1, 0.0), (2e-9, 1.2, 0.0)]
    data = binary_real("Transient Analysis", TRAN, rows, points=0)[:-8]  # cut inside the last point
    (p,) = parse_raw(data)
    assert p.partial and p.points == 2
    assert np.allclose(p["v(out)"], [1.0, 1.1])


def test_ascii_real_and_complex():
    real = header("DC transfer characteristic", [("v-sweep", "voltage"), ("v(out)", "voltage")], 3, kind="Values").decode()
    real += "".join(f" {i}\t{x:.15e}\n\t{2 * x:.15e}\n\n" for i, x in enumerate([0.0, 0.5, 1.0]))
    cplx = header("AC Analysis", AC, 2, True, kind="Values").decode()
    cplx += " 0\t1.000000000000000e+03,0.000000000000000e+00\n\t5.000000000000000e-01,-5.000000000000000e-01\n\n"
    cplx += " 1\t1.000000000000000e+04,0.000000000000000e+00\n\t1.000000000000000e-01,-3.000000000000000e-01\n\n"
    dc, ac = parse_raw((real + cplx).encode())
    assert np.allclose(dc.x, [0, 0.5, 1.0]) and np.allclose(dc["v(out)"], [0, 1, 2])
    assert ac.complex and np.allclose(ac.x, [1e3, 1e4])
    assert np.allclose(ac["v(out)"], [0.5 - 0.5j, 0.1 - 0.3j])


def test_errors_say_what_is_wrong():
    with pytest.raises(ValueError, match="Not a SPICE raw file"):
        parse_raw(b"hello\n")
    bad = header("x", TRAN, 1).replace(b"Flags: real", b"Flags: double")
    with pytest.raises(ValueError, match="Unsupported raw file flags"):
        parse_raw(bad)
    (p,) = parse_raw(binary_real("Operating Point", TRAN, [(0, 1, 2)]))
    with pytest.raises(KeyError, match="It has: time, v\\(out\\), i\\(v1\\)"):
        p["v(in)"]


FIXTURES = Path(__file__).resolve().parent / "fixtures"


def test_files_ngspice_wrote():
    # fixtures/rc.cir run by ngspice 47: an RC's operating point, AC and transient, written once
    # as ASCII and once as binary (`write <file> op1.all ac1.all tran1.all`).
    a = read_raw(FIXTURES / "rc-ascii.raw")
    b = read_raw(FIXTURES / "rc-bin.raw")
    assert [(p.name, p.points, p.complex) for p in a] == [("Operating Point", 1, False), ("AC Analysis", 16, True), ("Transient Analysis", 68, False)]
    for x, y in zip(a, b):
        assert x.names == y.names
        for n in x.names:
            assert np.allclose(x[n], y[n], rtol=1e-13, atol=0), (x.name, n)  # ASCII keeps 16 digits
    op, ac, tran = b
    assert op["v(out)"][0] == pytest.approx(1.0)
    assert np.allclose(ac["v(out)"], 1 / (1 + 2j * np.pi * ac.x * 1e-6), rtol=1e-6)
    assert tran.x[0] == 0 and tran.x[-1] == pytest.approx(2e-6)
