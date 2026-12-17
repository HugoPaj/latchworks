"""The wrappers against the real CLI (the installed app, LATCHWORKS_CLI or a checkout): skipped
when there is none. Simulation needs ngspice and the PDK's models, sign-off the decks' programs;
each is skipped, saying so, when the CLI reports them missing."""

import shutil
from pathlib import Path

import numpy as np
import pytest

import latchworks

EXAMPLES = Path(__file__).resolve().parents[1] / "examples" / "projects"

try:
    CLI = latchworks.find_cli()
except latchworks.LatchworksError as e:  # pragma: no cover - depends on the machine
    pytest.skip(f"no Latchworks CLI here: {e}", allow_module_level=True)


@pytest.fixture
def opamp(tmp_path):
    return shutil.copytree(EXAMPLES / "miller_opamp", tmp_path / "miller_opamp")


@pytest.fixture
def ring(tmp_path):
    return shutil.copytree(EXAMPLES / "ring_vco", tmp_path / "ring_vco")


def test_check(opamp):
    r = latchworks.check(opamp)
    assert r.ok and r.errors == 0
    assert "miller_opamp" in r.issues


def test_sim_with_plots(opamp):
    info = latchworks.pdk("sky130")
    if not info.installed:
        pytest.skip("SKY130's models are not installed here")
    r = latchworks.sim(opamp, raw=True)
    assert r.ok, r.data
    c = r.cell
    assert c.measured("Phase margin") > 45
    assert c.measured("m2") == c.measurements["m2"].value
    op = c.plot("Operating")
    assert abs(op["v(vdd)"][0] - 1.8) < 1e-9
    # The figures the CLI read from the same run agree with the arrays.
    assert abs(op["v(out)"][0] - c.figures["op v(out)"]) < 1e-9
    stb = c.plot("Stability")
    assert stb.complex and stb.x[0] < stb.x[-1]
    # The loop gain at the lowest frequency, from the arrays, is the run's DC loop gain.
    assert abs(20 * np.log10(abs(stb["loop_gain"][0])) - c.figures["stb loop gain (dB)"]) < 0.5
    assert "tt" in info.corners


def test_verify(opamp):
    if not latchworks.pdk("sky130").installed:
        pytest.skip("SKY130's models are not installed here")
    r = latchworks.verify(opamp)
    assert r.ok
    (cell,) = r.cells
    assert cell.runs >= 1 and cell.ok
    pm = next(row for row in cell.rows if row.name == "Phase margin")
    assert pm.min <= pm.typ <= pm.max


def test_export_spice(opamp, tmp_path):
    r = latchworks.export(opamp, "spice", tmp_path / "out")
    assert r.ok and any(f.endswith((".spice", ".cir", ".sp")) for f in r.files), r.files


def test_signoff(ring):
    r = latchworks.signoff(ring, checks=["drc-klayout"])
    (cell,) = r.cells
    assert cell.builtin_drc == 0 and cell.builtin_lvs_clean
    (deck,) = cell.reports
    if deck.status != "ran":
        pytest.skip(f"KLayout is not here: {deck.summary}")
    assert deck.clean and r.ok


def test_refusal_raises(opamp):
    with pytest.raises(latchworks.LatchworksError) as e:
        latchworks.run("sim", opamp, corner="nope")
    assert e.value.exit_code == 2 and "Corners:" in str(e.value)
