# latchworks (Python)

Script [Latchworks](https://github.com/HugoPaj/latchworks) from Python. You can check,
simulate, verify specs over corners, sign off and export a project. Each call is one run of
`latchworks cli … --json`, and the results come back as dataclasses. A simulation's plots come
back as NumPy arrays.

```python
import latchworks as lw

r = lw.sim("my-opamp", raw=True)          # one run; raw=True reads its plots back
cell = r.cell
print(cell.measured("Phase margin"))      # a spec, by name or id
stb = cell.plot("Stability")              # complex arrays for AC-like plots
gain_db = 20 * numpy.log10(abs(stb["loop_gain"]))

v = lw.verify("my-opamp")                 # every corner, temperature and supply
for row in v.cells[0].rows:
    print(row.name, row.min, row.typ, row.max, row.status, row.worst)

s = lw.signoff("my-opamp", checks=["drc-klayout", "lvs-netgen"])
print(s.ok, [d.summary for d in s.cells[0].reports])

lw.export("my-opamp", "gds", "out/")
```

It needs Python 3.10 or later and NumPy. Latchworks never starts this Python: your script calls
the CLI.

## Finding Latchworks

The package looks for the CLI in this order:

1. `LATCHWORKS_CLI`. This is the app's program (`cli` is added), `latchworks-mcp`, a
   `tools/cli.ts` (run by `node`), or a whole command line.
2. The installed app.
   - Linux: `latchworks` on `PATH` (the `.deb` and `.rpm` packages), or an AppImage in
     `~/Applications`.
   - macOS: `/Applications/Latchworks.app`.
   - Windows: `%LOCALAPPDATA%\Latchworks`.
3. `node tools/cli.ts` of a checkout that this package, or the current folder, is in.

## What is here

| | |
|---|---|
| `check`, `sim`, `verify`, `signoff`, `export`, `new`, `pdk` | Typed wrappers. Each result keeps the CLI's whole reply in `.data`. |
| `run(command, *args, **flags)` | Any other command, such as `run("density", project, die=2000)`. `flags` takes a mapping for the CLI's `--timeout`. |
| `read_raw(path)`, `parse_raw(bytes)` | SPICE raw files from ngspice and Xyce: binary and ASCII, real and complex, several plots per file. |
| `Project(folder)` | Change a part's value or a device's parameter in a copy of a project before a run. |

The CLI's exit codes decide what happens:

- Exit 0 and exit 1 return a result. Exit 1 means a check, spec or simulation failed, and the
  result says which.
- Exit 2 (bad usage or setup) raises `LatchworksError` with the CLI's own message and fix.

## Examples

These scripts run on copies of the projects in `examples/projects/`:

- `examples/corner_sweep.py`: every process corner, a table of the specs, and the loop gain
  read from the run's plot.
- `examples/optimise_compensation.py`: a bisection that sizes the Miller capacitor for the
  highest unity-gain frequency at a 60° phase margin.
- `examples/batch_signoff.py`: every project in a folder, checked and then signed off. It
  exits 1 when any cell is not clean.

## Tests

```
pip install -e ".[test]"
pytest
```

`tests/test_installed.py` runs against the real CLI and is skipped when there is none. CI
installs the desktop app on Linux, macOS and Windows, then runs the tests and the examples
against it (`.github/workflows/build.yml`).
