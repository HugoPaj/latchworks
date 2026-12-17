"""Finding and running the Latchworks command line (`latchworks cli … --json`).

Every call is one run of the CLI: its flags, its JSON and its exit codes (0 success, 1 a check,
spec or simulation failed, 2 bad usage or setup) are the stable surface this package wraps.
"""

from __future__ import annotations

import json
import os
import shlex
import shutil
import subprocess
import sys
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Mapping, Sequence


class LatchworksError(Exception):
    """The CLI could not be found, refused the call (exit 2), or wrote no result."""

    def __init__(self, message: str, *, exit_code: int | None = None, stderr: str = "", args: Sequence[str] = ()):
        super().__init__(message)
        self.exit_code = exit_code
        self.stderr = stderr
        self.command = list(args)


def _app_candidates() -> list[Path]:
    """Where the installed desktop app puts its program, per OS."""
    home = Path.home()
    if sys.platform == "darwin":
        return [Path("/Applications/Latchworks.app/Contents/MacOS/latchworks"), home / "Applications/Latchworks.app/Contents/MacOS/latchworks"]
    if sys.platform == "win32":
        out = []
        for var in ("LOCALAPPDATA", "ProgramFiles", "ProgramFiles(x86)"):
            base = os.environ.get(var)
            if base:
                out.append(Path(base) / "Latchworks" / "latchworks.exe")
        return out
    found = [Path("/usr/bin/latchworks"), Path("/usr/local/bin/latchworks")]
    for folder in (home / "Applications", home / ".local" / "bin", home / "Downloads"):
        if folder.is_dir():
            found.extend(sorted(folder.glob("Latchworks*.AppImage"), reverse=True))
    return found


def _checkout_cli(start: Path) -> Path | None:
    """`tools/cli.ts` of a Latchworks checkout at or above `start`."""
    for d in [start, *start.parents]:
        cli = d / "tools" / "cli.ts"
        if cli.is_file() and (d / "core").is_dir():
            return cli
    return None


def _split(value: str) -> list[str]:
    """A command line as its words. On Windows backslashes are kept (paths), and the quotes round
    a word, which `shlex` keeps there, are taken off."""
    if os.name != "nt":
        return shlex.split(value)
    return [w[1:-1] if len(w) >= 2 and w[0] == w[-1] and w[0] in "\"'" else w for w in shlex.split(value, posix=False)]


def _command_of(value: str) -> list[str]:
    """LATCHWORKS_CLI as a command: a command line that takes the CLI's arguments, or a single
    program (the app, whose `cli` is added; the MCP executable, likewise; a `cli.ts`, run by node)."""
    # A path to a program, spaces and all ("C:\\Users\\First Last\\...\\latchworks.exe").
    parts = [value] if Path(value).is_file() else _split(value)
    if len(parts) != 1:
        return parts
    p = parts[0]
    name = Path(p).name.lower()
    if name.endswith(".ts"):
        return [shutil.which("node") or "node", p]
    if name.startswith("latchworks") or name.endswith(".appimage"):
        return [p, "cli"]
    return parts


def find_cli() -> list[str]:
    """The command that runs the CLI: LATCHWORKS_CLI, else the installed app (`<app> cli`), else
    `node tools/cli.ts` of a checkout this package or the current folder is in."""
    env = os.environ.get("LATCHWORKS_CLI", "").strip()
    if env:
        return _command_of(env)
    on_path = shutil.which("latchworks")
    for p in ([Path(on_path)] if on_path else []) + _app_candidates():
        if p.is_file():
            return [str(p), "cli"]
    node = shutil.which("node")
    if node:
        for start in (Path(__file__).resolve().parent, Path.cwd().resolve()):
            cli = _checkout_cli(start)
            if cli:
                return [node, str(cli)]
    raise LatchworksError(
        "Latchworks is not installed here. Install the app (https://latchworks.org/download), "
        "or set LATCHWORKS_CLI to its program or to `node <checkout>/tools/cli.ts`."
    )


@dataclass
class CliRun:
    """One run of the CLI: what it was asked, its exit code, its JSON, and what it wrote to stderr."""

    args: list[str]
    exit_code: int
    data: Any
    stdout: str
    stderr: str

    @property
    def ok(self) -> bool:
        return self.exit_code == 0


def _flags(flags: Mapping[str, Any]) -> list[str]:
    out: list[str] = []
    for key, value in flags.items():
        if value is None or value is False:
            continue
        flag = "--" + key.replace("_", "-")
        if value is True:
            out.append(flag)
        elif isinstance(value, (list, tuple)):
            out += [flag, ",".join(str(v) for v in value)]
        elif isinstance(value, Mapping):
            out += [flag, ",".join(f"{k}={v}" for k, v in value.items())]
        else:
            out += [flag, str(value)]
    return out


def run(command: str, *positional: str | os.PathLike[str], json_output: bool = True, timeout: float | None = None, cli: Sequence[str] | None = None, flags: Mapping[str, Any] | None = None, **more: Any) -> CliRun:
    """Runs `latchworks cli <command> <positional…> --<flag> <value> … --json`.

    Keyword arguments are flags (`cell="top"` is `--cell top`, `no_cache=True` is `--no-cache`, a
    list is comma-separated); `flags` takes them as a mapping too, for a flag whose name is one of
    this function's own (the CLI's `--timeout`). `timeout` is this call's limit in seconds.
    Exit 0 and 1 return a `CliRun` (1: a check, spec or simulation failed, and `data` says which);
    exit 2, a crash or output that is not JSON raise `LatchworksError` with the CLI's own message.
    """
    argv = [*(cli or find_cli()), command, *(os.fspath(p) for p in positional), *_flags({**(flags or {}), **more})]
    if json_output:
        argv.append("--json")
    env = {**os.environ}
    env.pop("NODE_OPTIONS", None)
    try:
        proc = subprocess.run(argv, capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=timeout, env=env, stdin=subprocess.DEVNULL)
    except FileNotFoundError as e:
        raise LatchworksError(f"Could not start {argv[0]}: {e}. Set LATCHWORKS_CLI to the Latchworks program.", args=argv) from e
    except subprocess.TimeoutExpired as e:
        raise LatchworksError(f"latchworks cli {command} took longer than {timeout} s and was stopped.", args=argv) from e
    err = proc.stderr.strip()
    if proc.returncode not in (0, 1):
        last = err.splitlines()[-1] if err else f"exit {proc.returncode}"
        raise LatchworksError(f"latchworks cli {command}: {last}", exit_code=proc.returncode, stderr=proc.stderr, args=argv)
    data: Any = None
    if json_output:
        text = proc.stdout.strip()
        try:
            data = json.loads(text) if text else None
        except json.JSONDecodeError:
            # A note printed before the JSON: take the JSON that ends the output.
            start = text.find("{")
            try:
                data = json.loads(text[start:]) if start >= 0 else None
            except json.JSONDecodeError:
                data = None
        if data is None:
            raise LatchworksError(f"latchworks cli {command} wrote no JSON result (exit {proc.returncode}). {err.splitlines()[-1] if err else ''}".strip(), exit_code=proc.returncode, stderr=proc.stderr, args=argv)
    return CliRun(args=argv, exit_code=proc.returncode, data=data, stdout=proc.stdout, stderr=proc.stderr)
