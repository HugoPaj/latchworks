# Plug-ins and marketplaces

A plug-in is a folder with a manifest, `latchworks-plugin.json`. It brings content of known
kinds:

- PDK packages
- symbols
- tools
- agent skills
- Tcl scripts

A marketplace is a git repository, or a local folder, with a `marketplace.json` that lists
plug-ins, each pinned by hash. Anyone can host a marketplace, and users add the ones they trust.

The official marketplace is <https://github.com/HugoPaj/latchworks-plugins>. Latchworks adds it
by default, and the Latchworks maintainers review it. The app says that any other marketplace
is not reviewed.

Plug-ins are declarative. Latchworks reads their data and starts only the programs a tool
description names, as it does for add-ons. It never runs plug-in code of its own.

## Using plug-ins

| | |
|---|---|
| App | Help → Plug-ins: Installed, Marketplaces (browse, install, update, add or remove a marketplace) and Add-ons |
| CLI | `latchworks cli plugins [list\|add-marketplace <url\|dir>\|remove-marketplace <name>\|install <id>\|update [id]\|remove <id>] [--marketplace name] [--offline] [--json]` |
| MCP | the `plugins` tool (`action`: list, install, update, remove, add_marketplace, remove_marketplace, check) |

Plug-ins are installed in `~/.latchworks/plugins/<id>/`. The variable `LATCHWORKS_PLUGINS`
moves that folder.

Latchworks bundles some plug-ins. They cannot be removed, and the folder above does not hold
them:

- the three PDKs, `pdks/*/latchworks-plugin.json`;
- the sign-off tools, as `signoff-tools`.

A plug-in that provides a PDK under a bundled id replaces the bundled package. That is how a
PDK is updated between releases.

A plug-in loads whole or not at all. It is **off** when any of these hold:

- its manifest has an error;
- it does not fit this Latchworks: `requires` is checked on every start, so an app update can
  leave a plug-in behind;
- a file it names is missing or does not read.

Help → Plug-ins says why a plug-in is off and what to do. At start, a toast says so once.

A project whose PDK is not installed says which plug-in provides that PDK. It reads the
marketplaces' last copies, so this works offline.

## The manifest (API 1)

```jsonc
{
  "format": "latchworks.plugin/0",
  "id": "example-pdk",                 // lower case, digits, . _ -; the folder's name once installed
  "name": "Example PDK",
  "version": "1.2.0",
  "publisher": "Example Foundry",
  "license": "Apache-2.0",
  "description": "…",                  // optional
  "homepage": "https://…",             // optional
  "requires": { "latchworks": ">=0.3.24", "api": 1 },
  "provides": {
    "pdks":    ["pdk/pdk.json"],        // PDK packages (docs/pdk-package-format.md)
    "symbols": ["symbols/", { "pdk": "sky130", "path": "sky130-symbols/" }],
    "tools":   ["tools/mytool/tool.json"],
    "skills":  ["skills/example-tips/"],
    "scripts": ["scripts/*.tcl"]
  },
  "archives": {                        // optional: binaries, unpacked into the folder on install
    "linux-x64":    { "url": "https://…/mytool-linux-x64.tar.gz",    "sha256": "…", "size": 123 },
    "darwin-arm64": { "url": "https://…/mytool-darwin-arm64.tar.gz", "sha256": "…", "size": 123 }
  }
}
```

`requires.latchworks` is a version range. It takes an exact version (`0.3.24`; `0.3` means any
0.3.x), `^`, `~`, or comparators (`>=0.3.24 <0.5`).

`requires.api` must be the API this Latchworks reads.

- If the plug-in names a higher API, Latchworks tells the user to update Latchworks.
- If it names a lower one, Latchworks tells the user to update the plug-in.

### The kinds

**pdks**

- Each entry is a `pdk.json`, validated as a custom package is.
- The package's data (models, decks, foundry cells) is the first of these that exists:
  1. the plug-in's own `data/` folder beside the `pdk.json`;
  2. the data bundled with Latchworks, when the package's version is the same;
  3. the setup cache (`npm run setup <id>`).
- A `symbols/` folder beside the `pdk.json` is read as the package's own.

**symbols**

- Each entry is a folder of `<name>.json` symbols, or xschem `<name>.sym` symbols. The format
  is in docs/pdk-package-format.md, Symbols.
- A plain folder applies to the plug-in's own PDKs. `{pdk, path}` applies to another package's
  PDK.
- A symbol named after a device id draws that device.

**tools**

- Each entry is a `tool.json` in the add-ons' form: `tool`, `version`, `program`, and optionally
  `args` and `env` (with `{dir}`). `program` may come from the platform's archive.
- Latchworks looks for a tool in this order:
  1. `LATCHWORKS_<TOOL>`
  2. an installed add-on
  3. a plug-in's tool
  4. the bundled copy
  5. `PATH`
- The Xyce plug-in works this way: its `tool.json` comes in its archive, as `xyce/tool.json`.

**skills**

- Each entry is a folder with a `SKILL.md` (front matter `name`, `description`).
- The MCP server lists it as a resource, `latchworks://skills/<plugin>/<name>`.

**scripts**

- Each entry is a `.tcl` file, or `dir/*.tcl`.
- The Tcl console's Plug-in scripts menu lists them by plug-in. Layout → Run script and Ctrl+J
  open the console. A script runs on the open cell's layout, as one undo step.

Kinds that API 1 does not take:

- `pcells`: foundry PCells come with a later API (ecosystem plan C3).
- `simulators`: a simulator is added in code. Ship its program as a tool instead.

The check refuses both and says so.

## Checking a plug-in

```
latchworks cli plugin check <dir> [--json]
latchworks cli plugin test  <dir> [--devices a,b] [--no-sim] [--json]
```

`plugin check` extends `pdk check`. It checks:

- the manifest;
- every file the manifest names;
- each PDK, through the package checks;
- symbols, against the devices they draw;
- tool descriptions;
- skills' front matter;
- scripts, that they parse as Tcl;
- that the folder has no symbolic links.

Each finding has a severity, a path, a message and a fix. The check exits 1 on any error. It
also prints the folder's SHA-256, which a marketplace pins.

`plugin test` puts every device of the plug-in's PDKs through the device matrix that
`test/composition-matrix-engine.test.ts` uses:

1. A circuit built for the device's pins.
2. Its layout generated.
3. The built-in DRC and LVS, which must be clean.
4. When ngspice and the package's models are here, a simulation before and after layout (lumped
   extraction), with the operating point kept.

Anything that needs a missing program or missing data is skipped, and the report says so.

## Marketplaces

```jsonc
// marketplace.json
{
  "format": "latchworks.marketplace/0",
  "name": "example",                 // the marketplace's name in Latchworks
  "description": "…",
  "owner": "…",
  "plugins": [
    {
      "id": "example-pdk", "version": "1.2.0",
      "name": "Example PDK", "description": "…", "publisher": "…", "license": "…",
      "source": { "git": "https://github.com/example/example-pdk", "commit": "<40 hex>", "path": "plugin" },
      "sha256": "<the folder's SHA-256, as plugin check prints it>",
      "provides": { "pdks": ["example"] },       // by id: lets Latchworks name the plug-in a project needs
      "requires": { "latchworks": ">=0.3.24", "api": 1 }
    }
  ]
}
```

A source is one of three kinds. Each is pinned by a SHA-256:

| Source | Form | What the SHA-256 is |
|---|---|---|
| A git repository at a commit | `{git, commit, path?}` | the files' hash |
| An archive | `{url}` (`.tar.gz`) | the archive's hash; `size` is optional |
| A folder of the marketplace's own repository | `{path}` | the files' hash |

The files' hash is one `<sha256>  <path>` line per file, as `sha256sum` prints them:

- sorted by the paths' bytes;
- leaving out `.git` and the installer's record;
- hashed as a whole.

Installing a plug-in goes like this. Nothing half-installed is ever left where Latchworks looks.

1. Its source is fetched into a staging folder.
2. It is refused unless its hash matches the pin.
3. Its manifest must name the entry's id and version.
4. `requires` must fit this Latchworks.
5. The platform's archive is downloaded and refused unless its SHA-256 and size match. It is
   unpacked with no entry or link leaving the folder, and with no file replaced.
6. Every file is checked as `plugin check` checks it.
7. The plug-in is renamed into place. If that fails, the previous copy is put back.

The official marketplace's repository holds `sources.json` and a script that writes
`marketplace.json` from it. CI runs `plugin check`, `plugin test` and an install on every pull
request. `CODEOWNERS` names the reviewers. Copy that layout for a marketplace of your own.

## In the desktop app

`app/src-tauri/src/plugins.rs` reads the enabled plug-ins natively:

- PDK packages and their symbols: the list of PDKs, the simulator, the sign-off decks;
- tools;
- scripts.

Installing, updating, removing and the marketplaces go through the bundled command line
(`resources/mcp/latchworks-mcp cli plugins … --json`), so there is one installer.
