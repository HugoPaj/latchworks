# Latchworks inside IIC-OSIC-TOOLS

[IIC-OSIC-TOOLS](https://github.com/iic-jku/IIC-OSIC-TOOLS) is the all-in-one Docker image of open
source IC tools. It comes from the Department for Integrated Circuits at JKU, and its Docker Hub
image is `hpretl/iic-osic-tools`. Latchworks runs inside it two ways:

- the desktop app in the image's VNC desktop
- the headless CLI in a shell, using either the programs Latchworks ships or the image's own Magic,
  KLayout, Netgen, ngspice and Xyce

`.github/workflows/iic-osic-tools.yml` does the second every week on a pinned image release.

## What the image has

From its `_build/tool_metadata.yml` at release 2026.12:

| Program | In the image | Bundled with Latchworks |
|---|---|---|
| KLayout | 0.30.14 | 0.30.14 |
| Magic | 8.3.715 | 8.3.709 |
| Netgen | 1.5.336 | 1.5.272 |
| ngspice | 47 | 47 |
| Xyce | 7.10.0 | add-on 7.9.0 |

The paths in the image:

- **Programs:** under `/foss/tools/<tool>`, linked into `/foss/tools/bin`.
- **PDKs:** `/foss/pdks` (`$PDK_ROOT`).
- **Designs:** `/foss/designs` (`$DESIGNS`), mounted from `~/eda/designs` on the host by the
  image's start scripts.

`PATH` and `LD_LIBRARY_PATH` are set by `/etc/profile.d/iic-osic-tools-setup.sh`. Login and
interactive shells read it; `docker run … bash -c` does not, so source it yourself there.

Latchworks reads its own PDK packages and their data: the versions it pins, installed by the app
or by `npm run setup`. It does not use the image's `$PDK_ROOT`. A design made in Latchworks still
opens in the image's xschem, Magic and KLayout through the files it exports (`cli export`).

## The desktop app

Start the image in VNC mode (`./start_vnc.sh` from the IIC-OSIC-TOOLS folder) and open its
desktop. Download the Linux AppImage of Latchworks into `/foss/designs`, then run it in the
desktop's terminal:

```bash
cd /foss/designs
chmod +x Latchworks_*.AppImage
./Latchworks_*.AppImage --appimage-extract-and-run
```

`--appimage-extract-and-run` is needed because a container has no FUSE to mount the AppImage. It
unpacks the AppImage to a temporary folder on each start. To unpack it once instead, run
`./Latchworks_*.AppImage --appimage-extract` and then `squashfs-root/AppRun`. Keep projects under
`/foss/designs` so they stay on the host when the container stops.

## The CLI

The app carries the CLI. `latchworks cli <command> …` takes the same commands, flags and exit
codes as `node tools/cli.ts` in a checkout (see `latchworks cli --help`):

```bash
cd /foss/designs
./Latchworks_*.AppImage --appimage-extract           # once: squashfs-root/
squashfs-root/AppRun cli new amp --pdk sky130
squashfs-root/AppRun cli check amp --json
squashfs-root/AppRun cli signoff amp --json
```

By default these use the programs the app ships. To use the image's programs instead, hide the
bundled sign-off programs and name the simulators. The real paths matter for ngspice: its code
models sit beside the real binary, not beside the link in `/foss/tools/bin`.

```bash
source /etc/profile.d/iic-osic-tools-setup.sh        # only needed outside a login shell
export LATCHWORKS_SIGNOFF_TOOLS=""                   # Magic, KLayout and Netgen from PATH
export LATCHWORKS_NGSPICE="$(readlink -f "$(command -v ngspice)")"
export LATCHWORKS_XYCE="$(readlink -f "$(command -v Xyce)")"
squashfs-root/AppRun cli signoff amp --json
```

Each sign-off and simulation result records the programs it ran with and their versions
(`versions` in the JSON). `cli pins amp --freeze` pins the project to them; see
[compatibility.md](compatibility.md).

An AI agent in the image connects the same way as on any computer, through
`squashfs-root/AppRun mcp --project /foss/designs/amp`.

### From a checkout

The image's Node is Ubuntu's, older than the Node 24 Latchworks needs. Install Node 24 (for
example from nodejs.org into `~/.local`), then:

```bash
git clone https://github.com/HugoPaj/latchworks && cd latchworks
node tools/setup.ts --skip-signoff-tools            # PDK data and decks; the image's programs do the rest
LATCHWORKS_SIGNOFF_TOOLS="" node tools/cli.ts check <projectDir>
```

`tools/iic-osic-tools-ci.sh <part>` is what the CI job runs inside the image: the sign-off engine
tests of one PDK with every deck required, `tools/correlation.ts`, or the Xyce engine test. It
needs Node 24 on `PATH`, or the runner's Node mounted at `/opt/node`.

## The CI job

`.github/workflows/iic-osic-tools.yml` runs every Monday, and by hand with another image tag. It
pulls `hpretl/iic-osic-tools:<tag>` and runs `tools/iic-osic-tools-ci.sh` in it once per part:

- `sky130`, `gf180mcu`, `ihp-sg13g2` and `ihp-sg13g2-padring`: `test/signoff-engine-<part>.test.ts`
  with `LATCHWORKS_SIGNOFF_REQUIRED=1`
- `correlation`: `tools/correlation.ts`, with the table uploaded as an artifact
- `xyce`: `test/xyce-engine.test.ts` against the image's ngspice

A failure there and not in `build.yml` (which runs the bundled programs) is a version difference:

- If the newer program is right, fix Latchworks.
- If it is a known difference, list it in `KNOWN_DIFFERENCES` (`tools/correlation.ts`) with the
  reason.

To try a new image release, run the workflow by hand with its tag. Once it passes, move the
default tag in the workflow.
