// Project and PDK package formats (core/model/project-format.ts, docs/compatibility.md): every saved
// fixture of every format version opens through the readers and gives the checks it gave when it was
// saved; a format bump without its migration and fixtures fails here; an older folder is upgraded in
// memory and its first save keeps the old files, said once; a newer one is refused with what to do.
// Also the version pins (core/version-pins.ts) through the CLI's `pins` and MCP `pin_versions`.

import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  BACKUP_DIR,
  migratePdkData,
  migrateProjectFiles,
  NewerFormatError,
  PDK_FORMAT,
  PDK_FORMAT_VERSION,
  PDK_MIGRATIONS,
  PROJECT_FORMAT_VERSION,
  PROJECT_MIGRATIONS,
  useProjectFormatChain,
  type FormatMigration,
} from "../core/model/project-format.ts";
import { frozenPins, pinProblems, readPins, satisfiesVersion, versionRangeProblem } from "../core/version-pins.ts";
import { validateCustomPdk } from "../core/pdk-migrate.ts";
import { readProjectFiles, toFiles } from "../app/src/model/files.ts";
import { readProjectDir, runCli } from "../tools/cli.ts";
import { checkSummary, FIXTURES_DIR } from "../tools/format-fixtures.ts";
import { createMcpServer, handleJsonRpc, type JsonRpcMessage, type McpServer } from "../tools/mcp-server.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const temps: string[] = [];
const tempDir = () => {
  const d = mkdtempSync(join(tmpdir(), "lw-format-"));
  temps.push(d);
  return d;
};
test.after(() => {
  for (const d of temps) rmSync(d, { recursive: true, force: true });
});

/** Every file under `dir`, by path relative to it. */
function filesIn(dir: string, base = ""): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of readdirSync(join(dir, base), { withFileTypes: true })) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) Object.assign(out, filesIn(dir, rel));
    else out[rel] = readFileSync(join(dir, rel), "utf8");
  }
  return out;
}

const versions = () => readdirSync(FIXTURES_DIR).filter((n) => /^v\d+$/.test(n)).map((n) => Number(n.slice(1))).sort((a, b) => a - b);
const fixtureNames = (v: number) => readdirSync(join(FIXTURES_DIR, `v${v}`)).sort();

/** A fixture copied to a folder of its own (the readers may write a backup into it). */
function copyFixture(v: number, name: string): string {
  const dir = join(tempDir(), name);
  cpSync(join(FIXTURES_DIR, `v${v}`, name), dir, { recursive: true });
  rmSync(join(dir, "checks.json"));
  return dir;
}

let nextId = 1;
async function callTool(server: McpServer, name: string, args: Record<string, unknown>) {
  const r = (await handleJsonRpc(server, { jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } })) as JsonRpcMessage & { result?: any };
  assert.ok(r.result, JSON.stringify(r.error));
  return r.result as { content: { type: string; text?: string }[]; structuredContent?: any; isError?: boolean };
}
const replyText = (r: { content: { text?: string }[] }) => r.content.map((c) => c.text ?? "").join("\n");

// ---------- the guard ----------

test("every format version has its fixtures, and every older one a migration", () => {
  // Bumping PROJECT_FORMAT_VERSION needs: the previous version's fixtures saved before the bump
  // (node tools/format-fixtures.ts), and the migration from it in PROJECT_MIGRATIONS.
  const have = versions();
  for (let v = 0; v <= PROJECT_FORMAT_VERSION; v++) assert.ok(have.includes(v), `test/fixtures/projects/v${v} is missing: run node tools/format-fixtures.ts before bumping the format past ${v}.`);
  assert.ok(Math.max(...have) <= PROJECT_FORMAT_VERSION, "fixtures of a format newer than this build");
  assert.equal(PROJECT_MIGRATIONS.length, PROJECT_FORMAT_VERSION, "one migration per older project format");
  PROJECT_MIGRATIONS.forEach((m, i) => assert.equal(m.from, i, `PROJECT_MIGRATIONS[${i}] must migrate from ${i}`));
  assert.equal(PDK_MIGRATIONS.length, PDK_FORMAT_VERSION, "one migration per older PDK package format");
  PDK_MIGRATIONS.forEach((m, i) => assert.equal(m.from, i, `PDK_MIGRATIONS[${i}] must migrate from ${i}`));
  // The type of Project.format names the same version.
  const types = readFileSync(join(ROOT, "core/model/types.ts"), "utf8");
  assert.match(types, new RegExp(`format: "latchworks\\.project/${PROJECT_FORMAT_VERSION}"`), "Project.format's literal type in core/model/types.ts");
  // The desktop backend's PDK validator reads up to the same version.
  const rust = readFileSync(join(ROOT, "app/src-tauri/src/sim/pdk.rs"), "utf8");
  assert.match(rust, new RegExp(`const PDK_FORMAT_VERSION: u32 = ${PDK_FORMAT_VERSION};`), "PDK_FORMAT_VERSION in app/src-tauri/src/sim/pdk.rs");
  // The packages shipped are at the current format.
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) assert.equal(JSON.parse(readFileSync(join(ROOT, "pdks", id, "pdk.json"), "utf8")).format, PDK_FORMAT, id);
});

test("today's chain is the identity: a current folder reads unchanged and saves the same files", () => {
  assert.equal(PROJECT_MIGRATIONS.length, 0);
  for (const name of fixtureNames(PROJECT_FORMAT_VERSION)) {
    const { "checks.json": _c, ...files } = filesIn(join(FIXTURES_DIR, `v${PROJECT_FORMAT_VERSION}`, name));
    const m = migrateProjectFiles(files);
    assert.equal(m.files, files, name);
    const read = readProjectFiles(files);
    assert.equal(read.migration, null, name);
    assert.equal(read.backup, null, name);
    assert.deepEqual(toFiles(read.project), files, `${name} saves as it was read`);
  }
});

// ---------- every fixture through the readers ----------

for (const v of versions()) {
  for (const name of fixtureNames(v)) {
    test(`format ${v} fixture ${name} opens with the same checks (CLI, MCP folder store, app loader)`, async () => {
      const expected = JSON.parse(readFileSync(join(FIXTURES_DIR, `v${v}`, name, "checks.json"), "utf8"));
      const dir = copyFixture(v, name);
      const files = filesIn(dir);
      // The app's loader (and the dev backend's, which hands it the same files).
      const app = readProjectFiles(files);
      assert.deepEqual(checkSummary(app.project), expected, "app loader");
      assert.equal(!!app.backup, v < PROJECT_FORMAT_VERSION, "a backup only for an older format");
      // The CLI's folder reader, and `check` on it.
      const cli = readProjectDir(dir);
      assert.deepEqual(checkSummary(cli), expected, "CLI reader");
      const r = await runCli(["check", dir, "--json"]);
      const report = JSON.parse(r.stdout);
      const viaCli = Object.fromEntries(report.cells.map((c: { cell: string; issues: { id: string; severity: string }[] }) => [c.cell, c.issues.map((i) => `${i.severity} ${i.id}`).sort()]));
      assert.deepEqual(viaCli, expected, "cli check");
      assert.equal(r.code, Object.values(expected).flat().some((x) => String(x).startsWith("error")) ? 1 : 0);
      // The MCP server on the folder.
      const server = await createMcpServer({ projectDir: dir, log: () => {} });
      try {
        for (const cell of Object.keys(expected)) {
          const d = await callTool(server, "describe_circuit", { cell });
          assert.ok(!d.isError, `MCP describes ${cell}: ${replyText(d)}`);
        }
      } finally {
        await server.close();
      }
      // Reading changed nothing in the folder.
      assert.deepEqual(filesIn(dir), files);
    });
  }
}

// ---------- an older folder, through a stand-in chain ----------

/** A stand-in format 1 whose migration marks the project, so it is seen to have run. */
const STEP: FormatMigration = {
  from: 0,
  note: "test: marks the project's name",
  migrate(files) {
    const p = JSON.parse(files["project.json"]);
    return { ...files, "project.json": JSON.stringify({ ...p, name: `${p.name} (migrated)` }, null, 2) + "\n" };
  },
};

test("an older folder opens migrated in the CLI; its first save keeps the old files and says so once", async () => {
  const restore = useProjectFormatChain([STEP], 1);
  try {
    const dir = copyFixture(0, "ring_vco");
    const before = filesIn(dir);
    const r = await runCli(["check", dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /backup/, "reading writes nothing and says nothing");
    assert.deepEqual(filesIn(dir), before);
    // `pins --clear` saves the project.
    const s1 = await runCli(["pins", dir, "--clear"]);
    assert.equal(s1.code, 0, s1.stderr);
    assert.match(s1.stderr, new RegExp(`old files are in ${BACKUP_DIR}/0`));
    const after = filesIn(dir);
    for (const [name, text] of Object.entries(before)) assert.equal(after[`${BACKUP_DIR}/0/${name}`], text, `backup of ${name}`);
    assert.ok(after[`${BACKUP_DIR}/0/README.txt`]);
    assert.equal(after[`${BACKUP_DIR}/.gitignore`], "*\n");
    const saved = JSON.parse(after["project.json"]);
    assert.equal(saved.format, "latchworks.project/1");
    assert.equal(saved.name, "ring_vco (migrated)");
    for (const c of saved.cells) assert.equal(JSON.parse(after[c.file]).format, "latchworks.cell/1");
    // Once: the next save is of a current folder.
    const s2 = await runCli(["pins", dir, "--clear"]);
    assert.equal(s2.code, 0);
    assert.doesNotMatch(s2.stderr, /backup/);
    assert.equal(JSON.parse(filesIn(dir)["project.json"]).name, "ring_vco (migrated)", "not migrated twice");
  } finally {
    restore();
  }
});

test("an older folder through the MCP folder store: the save's reply says where the old files are", async () => {
  const restore = useProjectFormatChain([STEP], 1);
  try {
    const dir = copyFixture(0, "ldo");
    const server = await createMcpServer({ projectDir: dir, log: () => {} });
    try {
      const shown = await callTool(server, "pin_versions", {});
      assert.ok(!shown.isError, replyText(shown));
      assert.doesNotMatch(replyText(shown), /backup/);
      const cleared = await callTool(server, "pin_versions", { action: "clear" });
      assert.ok(!cleared.isError, replyText(cleared));
      assert.match(replyText(cleared), new RegExp(`old files are in ${BACKUP_DIR}/0`));
      assert.ok(existsSync(join(dir, BACKUP_DIR, "0", "project.json")));
      const again = await callTool(server, "pin_versions", { action: "clear" });
      assert.doesNotMatch(replyText(again), /backup/, "said once");
    } finally {
      await server.close();
    }
  } finally {
    restore();
  }
});

test("an older folder in the app's loader: migrated in memory, with the backup its first save writes", () => {
  const restore = useProjectFormatChain([STEP], 1);
  try {
    const { "checks.json": _c, ...files } = filesIn(join(FIXTURES_DIR, "v0", "strongarm"));
    const read = readProjectFiles(files);
    assert.deepEqual(read.migration && { from: read.migration.from, to: read.migration.to }, { from: 0, to: 1 });
    assert.equal(read.project.name, "strongarm (migrated)");
    assert.equal(read.backup?.[`${BACKUP_DIR}/0/project.json`], files["project.json"]);
    assert.ok(Object.keys(read.backup!).every((k) => k.startsWith(`${BACKUP_DIR}/`)));
    // The files it saves are at the new version.
    const out = toFiles(read.project);
    assert.equal(JSON.parse(out["project.json"]).format, "latchworks.project/1");
  } finally {
    restore();
  }
});

test("a gap in the chain is refused, not skipped", () => {
  const restore = useProjectFormatChain([], 1);
  try {
    const { "checks.json": _c, ...files } = filesIn(join(FIXTURES_DIR, "v0", "ldo"));
    assert.throws(() => migrateProjectFiles(files), /no way to read project format 0/);
  } finally {
    restore();
  }
});

// ---------- a newer folder or package ----------

test("a project saved by a newer Latchworks is refused with the version it needs (exit 2)", async () => {
  const dir = copyFixture(0, "ldo");
  const p = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
  writeFileSync(join(dir, "project.json"), JSON.stringify({ ...p, format: `latchworks.project/${PROJECT_FORMAT_VERSION + 1}` }));
  const r = await runCli(["check", dir]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, new RegExp(`newer Latchworks \\(format ${PROJECT_FORMAT_VERSION + 1}; this version reads up to ${PROJECT_FORMAT_VERSION}\\)\\. Update Latchworks to open it\\.`));
  // A cell file from a newer version, copied into a current folder, the same way.
  const dir2 = copyFixture(0, "ldo");
  const cellFile = JSON.parse(readFileSync(join(dir2, "project.json"), "utf8")).cells[0].file;
  const cell = JSON.parse(readFileSync(join(dir2, cellFile), "utf8"));
  writeFileSync(join(dir2, cellFile), JSON.stringify({ ...cell, format: `latchworks.cell/${PROJECT_FORMAT_VERSION + 3}` }));
  assert.throws(() => readProjectFiles(filesIn(dir2)), (e: unknown) => e instanceof NewerFormatError && e.found === PROJECT_FORMAT_VERSION + 3);
  // Not a project at all.
  assert.throws(() => migrateProjectFiles({ "project.json": JSON.stringify({ format: "something/1" }) }), /not a Latchworks project/);
});

test("a PDK package of a newer format is refused with the version it needs", () => {
  const sky = JSON.parse(readFileSync(join(ROOT, "pdks/sky130/pdk.json"), "utf8"));
  const r = validateCustomPdk({ ...sky, id: "mine", format: `latchworks.pdk/${PDK_FORMAT_VERSION + 1}` });
  assert.equal(r.ok, false);
  assert.match((r as { errors: string[] }).errors.join("\n"), /needs a newer Latchworks .*Update Latchworks to load it\./);
  assert.throws(() => migratePdkData({ format: `latchworks.pdk/${PDK_FORMAT_VERSION + 1}` }), NewerFormatError);
  assert.equal(migratePdkData(sky), sky, "the current format is read as it is");
});

// ---------- version pins ----------

test("version ranges", () => {
  const yes: [string, string][] = [["0.3.23", "0.3.23"], ["0.3.23", "0.3"], ["0.3.30", "^0.3.23"], ["0.3.24", "~0.3.23"], ["1.4.0", "^1.2"], ["0.3.23", ">=0.3.23 <0.4.0"], ["v47", "47"], ["8.3.709", "8.3.709"]];
  const no: [string, string][] = [["0.4.0", "^0.3.23"], ["0.3.22", ">=0.3.23"], ["0.3.23", "0.3.24"], ["2.0.0", "^1.2"], ["0.0.5", "^0.0.4"], ["0.4.0", "~0.3.23"], ["dev", "0.3.23"]];
  for (const [v, r] of yes) assert.ok(satisfiesVersion(v, r), `${v} in ${r}`);
  for (const [v, r] of no) assert.ok(!satisfiesVersion(v, r), `${v} not in ${r}`);
  assert.equal(versionRangeProblem(">=0.3 <0.4"), null);
  assert.match(versionRangeProblem("latest") ?? "", /not a version/);
  assert.equal(readPins(null), undefined);
  assert.deepEqual(readPins({ app: "latest", simulators: { ngspice: "47", "bad name": "1" }, tools: [] }), { simulators: { ngspice: "47" } });
  assert.equal(readPins({ app: "nope" }), undefined);
});

test("pins against what is installed: each difference named with a fix", () => {
  const project = { pdk: { id: "sky130", version: "1.0.0" }, pins: { app: "0.3.23", simulators: { ngspice: "47", xyce: "7.9" }, tools: { magic: "8.3.709", klayout: "0.30.14" } } };
  const p = pinProblems(project, { app: "0.4.0", pdkVersion: "1.0.1", simulators: { ngspice: "47", xyce: null }, tools: { magic: "8.3.709", klayout: "0.30.15" } });
  assert.deepEqual(p.map((x) => x.id).sort(), ["pin-app", "pin-pdk", "pin-simulator-xyce", "pin-tool-klayout"]);
  for (const x of p) assert.ok(x.fix.length > 10 && x.title.endsWith("."), JSON.stringify(x));
  assert.deepEqual(pinProblems(project, { app: "0.3.23", pdkVersion: "1.0.0" }), [], "what is not known here is not compared");
  assert.deepEqual(pinProblems({ pdk: project.pdk }, { app: "9.9.9", pdkVersion: "2" }), [], "nothing pinned, nothing said");
  const frozen = frozenPins({ app: "0.3.23", simulators: { ngspice: "47", xyce: null, vacask: "unknown" }, tools: { magic: "8.3.709" } }, "2026-12-16T00:00:00.000Z");
  assert.deepEqual(frozen, { app: "0.3.23", simulators: { ngspice: "47" }, tools: { magic: "8.3.709" }, frozenAt: "2026-12-16T00:00:00.000Z" });
});

test("cli pins: shown, a difference exits 1 and is a warning of check; cleared", async () => {
  const dir = copyFixture(0, "ring_vco");
  const p = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
  writeFileSync(join(dir, "project.json"), JSON.stringify({ ...p, pins: { app: "0.0.1", frozenAt: "2026-12-16T00:00:00.000Z" } }, null, 2));
  const shown = await runCli(["pins", dir, "--json"]);
  assert.equal(shown.code, 1);
  const out = JSON.parse(shown.stdout);
  assert.deepEqual(out.pins, { app: "0.0.1", frozenAt: "2026-12-16T00:00:00.000Z" });
  assert.deepEqual(out.problems.map((x: { id: string }) => x.id), ["pin-app"]);
  const check = await runCli(["check", dir, "--json"]);
  assert.equal(check.code, 0, "a pin is a warning, never an error");
  assert.equal(JSON.parse(check.stdout).pins[0].id, "pin-app");
  const cleared = await runCli(["pins", dir, "--clear", "--json"]);
  assert.equal(cleared.code, 0);
  assert.equal(JSON.parse(readFileSync(join(dir, "project.json"), "utf8")).pins, undefined);
  assert.equal((await runCli(["pins", dir, "--freeze", "--clear"])).code, 2);
});

test("MCP pin_versions shows the pins and what differs", async () => {
  const dir = copyFixture(0, "ring_vco");
  const p = JSON.parse(readFileSync(join(dir, "project.json"), "utf8"));
  writeFileSync(join(dir, "project.json"), JSON.stringify({ ...p, pins: { app: "0.0.1" } }, null, 2));
  const server = await createMcpServer({ projectDir: dir, log: () => {} });
  try {
    const r = await callTool(server, "pin_versions", { action: "show" });
    assert.ok(!r.isError, replyText(r));
    const json = r.structuredContent ?? JSON.parse(r.content[0].text!);
    assert.deepEqual(json.problems.map((x: { id: string }) => x.id), ["pin-app"]);
    const bad = await callTool(server, "pin_versions", { action: "thaw" });
    assert.ok(bad.isError);
  } finally {
    await server.close();
  }
});
