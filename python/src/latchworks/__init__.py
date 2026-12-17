"""Latchworks from Python: a thin wrapper over the `latchworks cli … --json` command line.

    import latchworks as lw

    r = lw.sim("my-project", raw=True)
    print(r.cell.measured("Phase margin"))
    ac = r.cell.plot("AC")
    gain_db = 20 * numpy.log10(abs(ac["v(out)"]))

The CLI is found as LATCHWORKS_CLI, else the installed app, else `node tools/cli.ts` of a
checkout. Latchworks never starts this Python: your script calls the CLI.
"""

from ._cli import CliRun, LatchworksError, find_cli, run
from .commands import (
    CellRun,
    CellSignoff,
    CellVerdict,
    CheckResult,
    DeckReport,
    ExportResult,
    Issue,
    Measurement,
    PdkInfo,
    SignoffResult,
    SimResult,
    SpecRow,
    VerifyResult,
    check,
    export,
    new,
    pdk,
    signoff,
    sim,
    verify,
)
from .project import Project
from .raw import Plot, Variable, parse_raw, read_raw

__version__ = "0.3.24"

__all__ = [
    "CellRun",
    "CellSignoff",
    "CellVerdict",
    "CheckResult",
    "CliRun",
    "DeckReport",
    "ExportResult",
    "Issue",
    "LatchworksError",
    "Measurement",
    "PdkInfo",
    "Plot",
    "Project",
    "SignoffResult",
    "SimResult",
    "SpecRow",
    "Variable",
    "VerifyResult",
    "check",
    "export",
    "find_cli",
    "new",
    "parse_raw",
    "pdk",
    "read_raw",
    "run",
    "signoff",
    "sim",
    "verify",
]
