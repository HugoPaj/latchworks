// Large foundry cell files (the IHP pad library) ship Brotli-compressed in the desktop app's
// bundle: tools/bundle.ts packs every file of a package's tech/cells over PACK_OVER_BYTES into
// `<file>.br`, and every Node reader (CLI, MCP server, dev backend) unpacks it through
// readTechFile and checks it against the SHA-256 the package pins for its subset. The Rust
// side has its own test (`packed_foundry_cell_files_are_unpacked`). No installed data needed.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gdsSubset, writeGds, type GdsCell } from "../core/gds.ts";
import { foundryGdsBytes, PACK_OVER_BYTES, PACKED_SUFFIX, pinnedTechFileSha256, registerFoundryLoader } from "../core/foundry-cells.ts";
import { loadPdk, packLargeFiles, readPackedFile, readTechFile } from "../core/pdk-node.ts";
import type { PdkSource } from "../core/pdk.ts";

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

/** A GDS library with a parent placing a child, plus an unrelated cell the subset drops. */
function library(modified: Date): Uint8Array {
  const cells: GdsCell[] = [
    { name: "child", boxes: [{ layer: 8, datatype: 0, x1: 0, y1: 0, x2: 100, y2: 50 }] },
    { name: "pad", boxes: [{ layer: 134, datatype: 0, x1: 0, y1: 0, x2: 80000, y2: 3000 }], refs: [{ cell: "child", x: 10, y: 20 }] },
    { name: "other", boxes: [{ layer: 10, datatype: 0, x1: 0, y1: 0, x2: 5, y2: 5 }] },
  ];
  return writeGds({ name: "lib", userUnit: 0.001, dbUnit: 1e-9, modified, cells });
}

test("gdsSubset is deterministic (a fixed library date) and cutting its own output again gives the same bytes", (t) => {
  const source = library(new Date(2019, 4, 6, 7, 8, 9));
  t.mock.timers.enable({ apis: ["Date"], now: new Date(2025, 0, 2, 3, 4, 5).getTime() });
  const a = gdsSubset(source, ["pad"], "io");
  t.mock.timers.setTime(new Date(2026, 6, 8, 9, 10, 11).getTime());
  const b = gdsSubset(source, ["pad"], "io");
  t.mock.timers.reset();
  assert.deepEqual(a, b, "the same source cut at two times gives the same bytes");
  assert.deepEqual(gdsSubset(a, ["pad"], "io"), a);
});

test("every package's subset is pinned, and pinnedTechFileSha256 finds the pin from the file's tech path", () => {
  for (const id of ["sky130", "gf180mcu", "ihp-sg13g2"]) {
    const pdk = loadPdk(id);
    for (const src of pdk.sources) {
      for (const sub of src.subset ?? []) {
        assert.match(sub.sha256 ?? "", /^[0-9a-f]{64}$/, `${id}: ${sub.to} pins its SHA-256`);
        const file = `${src.dest}/${sub.to}`.replace(/^tech\//, "");
        assert.equal(pinnedTechFileSha256(pdk, file), sub.sha256);
        assert.equal(pinnedTechFileSha256(pdk, `./${file}`), sub.sha256);
      }
    }
  }
  const ihp = loadPdk("ihp-sg13g2");
  assert.ok(pinnedTechFileSha256(ihp, "cells/sg13g2_io.gds"));
  assert.equal(pinnedTechFileSha256(ihp, "cells/cdl/sg13g2_io.cdl"), null, "files a subset does not make are not pinned");
});

test("packLargeFiles packs only files over the limit, round-trips them, reuses its cache; readers unpack and check the pin", () => {
  const dir = mkdtempSync(join(tmpdir(), "latchworks-packed-"));
  try {
    const cells = join(dir, "data", "tech", "cells");
    mkdirSync(join(cells, "cdl"), { recursive: true });
    // A file over the limit (repetitive, like a GDS), a small one beside it and one in a sub-folder.
    const big = gdsSubset(library(new Date()), ["pad"], "io");
    const large = new Uint8Array(Math.ceil((PACK_OVER_BYTES + 1) / big.length) * big.length);
    for (let i = 0; i < large.length; i += big.length) large.set(big, i);
    writeFileSync(join(cells, "io.gds"), large);
    writeFileSync(join(cells, "cdl", "io.cdl"), ".subckt pad p\n.ends\n");
    writeFileSync(join(cells, "cdl", "big.cdl"), "* x\n".repeat(PACK_OVER_BYTES));
    const cache = join(dir, "cache");
    const first = packLargeFiles(cells, cache);
    assert.deepEqual(first.map((p) => p.file).sort(), ["cdl/big.cdl", "io.gds"]);
    for (const p of first) assert.ok(p.packed < p.bytes / 10, `${p.file}: ${p.bytes} -> ${p.packed}`);
    assert.ok(!existsSync(join(cells, "io.gds")) && existsSync(join(cells, "io.gds" + PACKED_SUFFIX)));
    assert.ok(existsSync(join(cells, "cdl", "io.cdl")), "small files stay as they are");
    assert.deepEqual(readPackedFile(join(cells, "io.gds")), large);
    assert.equal(readPackedFile(join(cells, "none.gds")), null);
    // The cache holds the packed bytes by SHA-256; packing the same file again reuses them.
    assert.ok(existsSync(join(cache, sha(large) + PACKED_SUFFIX)));
    writeFileSync(join(cells, "io.gds"), large);
    rmSync(join(cells, "io.gds" + PACKED_SUFFIX));
    const again = packLargeFiles(cells, cache);
    assert.deepEqual(again.map((p) => p.file), ["io.gds"]);
    assert.deepEqual(readFileSync(join(cells, "io.gds" + PACKED_SUFFIX)), readFileSync(join(cache, sha(large) + PACKED_SUFFIX)));
    // A damaged cache entry is not shipped: it is packed afresh.
    writeFileSync(join(cache, sha(large) + PACKED_SUFFIX), Buffer.from("not brotli"));
    writeFileSync(join(cells, "io.gds"), large);
    rmSync(join(cells, "io.gds" + PACKED_SUFFIX));
    packLargeFiles(cells, cache);
    assert.deepEqual(readPackedFile(join(cells, "io.gds")), large);

    // readTechFile: unpacks, checks the package's pin, stays inside tech.
    const source = (pin: string): PdkSource => ({ type: "files", baseUrl: "https://example.invalid/", files: ["io.gds"], dest: "tech/cells", subset: [{ from: "x.gds", to: "io.gds", structures: ["pad"], sha256: pin }] });
    const pkg = (pin: string) => ({ id: "demo", dataDir: join(dir, "data"), sources: [source(pin)] });
    assert.deepEqual(readTechFile(pkg(sha(large)), "cells/io.gds"), large);
    assert.throws(() => readTechFile(pkg("0".repeat(64)), "cells/io.gds"), /damaged or from another version.*Reinstall the PDK \(or run `npm run setup demo`\)/);
    assert.deepEqual(new TextDecoder().decode(readTechFile(pkg(sha(large)), "cells/cdl/io.cdl")!), ".subckt pad p\n.ends\n", "unpinned files pass through");
    assert.equal(readTechFile(pkg(sha(large)), "../secret"), null);
    assert.equal(readTechFile(pkg(sha(large)), "cells/none.gds"), null);
    // The exporter's loader sees the unpacked bytes.
    registerFoundryLoader("demo-packed", (f) => readTechFile(pkg(sha(large)), f));
    assert.deepEqual(foundryGdsBytes("demo-packed", "cells/io.gds"), large);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
