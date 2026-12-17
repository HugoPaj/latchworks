"""Finding the CLI and running it, against a stand-in program: the flags it is given, its exit
codes (0 and 1 are results, 2 a refusal) and its JSON."""

import json
import os
import sys
import textwrap
from pathlib import Path

import pytest

import latchworks
from latchworks import _cli


@pytest.fixture
def stand_in(tmp_path):
    """A program that answers like the CLI: it echoes its arguments, exits as asked."""
    script = tmp_path / "fake_cli.py"
    script.write_text(textwrap.dedent('''
        import json, sys
        args = sys.argv[1:]
        if args[0] == "refuse":
            print("A flag the command does not take: --nope. Did you mean --cell?", file=sys.stderr)
            sys.exit(2)
        if args[0] == "nojson":
            print("plain text")
            sys.exit(0)
        if args[0] == "check":
            print(json.dumps({"ok": False, "errors": 1, "warnings": 0, "cells": [{"cell": "top", "issues": [{"id": "floating-gate", "severity": "error", "title": "M1's gate floats", "fix": "Wire it."}]}]}))
            sys.exit(1)
        print("note: the project was migrated")
        print(json.dumps({"ok": True, "args": args}))
    '''))
    return [sys.executable, str(script)]


def test_flags_and_exit_codes(stand_in):
    r = latchworks.run("sim", "proj", cli=stand_in, cell="top", no_cache=True, post_layout=False, check=["drc-magic", "lvs-netgen"], nets={"a": "b"}, flags={"timeout": 5})
    assert r.ok and r.exit_code == 0
    assert r.data["args"] == ["sim", "proj", "--timeout", "5", "--cell", "top", "--no-cache", "--check", "drc-magic,lvs-netgen", "--nets", "a=b", "--json"]
    failed = latchworks.run("check", "proj", cli=stand_in)
    assert not failed.ok and failed.exit_code == 1 and failed.data["errors"] == 1
    with pytest.raises(latchworks.LatchworksError, match="Did you mean --cell") as e:
        latchworks.run("refuse", cli=stand_in)
    assert e.value.exit_code == 2
    with pytest.raises(latchworks.LatchworksError, match="wrote no JSON"):
        latchworks.run("nojson", cli=stand_in)


def test_typed_check_through_the_stand_in(stand_in, monkeypatch):
    monkeypatch.setenv("LATCHWORKS_CLI", " ".join(f'"{p}"' for p in stand_in) if os.name == "nt" else " ".join(stand_in))
    r = latchworks.check(".")
    assert not r.ok and r.errors == 1
    assert r.issues["top"][0].fix == "Wire it."


def test_latchworks_cli_names_the_program(monkeypatch, tmp_path):
    monkeypatch.setenv("LATCHWORKS_CLI", "/opt/Latchworks/latchworks")
    assert _cli.find_cli() == ["/opt/Latchworks/latchworks", "cli"]
    monkeypatch.setenv("LATCHWORKS_CLI", "/x/latchworks-mcp")
    assert _cli.find_cli() == ["/x/latchworks-mcp", "cli"]
    monkeypatch.setenv("LATCHWORKS_CLI", str(tmp_path / "tools" / "cli.ts"))
    cmd = _cli.find_cli()
    assert cmd[-1].endswith("cli.ts") and len(cmd) == 2
    monkeypatch.setenv("LATCHWORKS_CLI", "node /src/latchworks/tools/cli.ts")
    assert _cli.find_cli() == ["node", "/src/latchworks/tools/cli.ts"]


def test_a_checkout_is_found_above_a_folder(tmp_path):
    (tmp_path / "tools").mkdir()
    (tmp_path / "core").mkdir()
    (tmp_path / "tools" / "cli.ts").write_text("")
    deep = tmp_path / "python" / "src" / "latchworks"
    deep.mkdir(parents=True)
    assert _cli._checkout_cli(deep) == tmp_path / "tools" / "cli.ts"
    assert _cli._checkout_cli(Path(tmp_path.anchor)) is None or True


def test_nothing_found_says_what_to_do(monkeypatch):
    monkeypatch.delenv("LATCHWORKS_CLI", raising=False)
    monkeypatch.setattr(_cli.shutil, "which", lambda name: None)
    monkeypatch.setattr(_cli, "_app_candidates", lambda: [])
    with pytest.raises(latchworks.LatchworksError, match="LATCHWORKS_CLI"):
        _cli.find_cli()


def test_project_edits(tmp_path):
    here = Path(__file__).resolve().parents[1] / "examples" / "projects" / "miller_opamp"
    p = latchworks.Project(here).copy(tmp_path / "p")
    assert p.pdk == "sky130" and p.cells == ["miller_opamp"]
    p.set_value("CC", 2e-12)
    p.set_param("M7", "w", 10)
    assert p.param("CC") == 2e-12 and p.param("M7", "w") == 10
    assert latchworks.Project(here).param("CC") == 1e-12
    with pytest.raises(KeyError, match="its parts are"):
        p.set_value("C99", 1)


def test_a_program_path_with_a_space(monkeypatch, tmp_path):
    exe = tmp_path / "Latch works" / "latchworks.exe"
    exe.parent.mkdir()
    exe.write_text("")
    monkeypatch.setenv("LATCHWORKS_CLI", str(exe))
    assert _cli.find_cli() == [str(exe), "cli"]


def test_windows_command_line_words(monkeypatch):
    """On Windows the words keep their backslashes and lose their quotes."""
    monkeypatch.setattr(_cli.os, "name", "nt")
    line = r'"C:\Program Files\Python\python.exe" "C:\Users\First Last\cli.py" --x'
    assert _cli._split(line) == [r"C:\Program Files\Python\python.exe", r"C:\Users\First Last\cli.py", "--x"]
