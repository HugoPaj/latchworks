// OASIS (SEMI P39) stream format: a writer and a reader for the same library model as GDSII
// (core/gds.ts), so a layout can be written to and read from either.
// Pure: runs in the UI, in Node and in Tauri. No PDK knowledge lives here.
//
// The writer emits plain records (no compression, no repetitions, names written in place):
// RECTANGLE for boxes, POLYGON (g-delta point lists), PATH, TEXT and PLACEMENT (with the
// mirror and a quarter-turn angle, or an exact angle and magnification). The reader takes
// any OASIS file: CBLOCK (RFC 1951 deflate) streams, name tables (wherever they sit), modal
// variables, absolute and relative coordinates, all repetition and point-list kinds,
// trapezoids, ctrapezoids (as polygons), circles (as polygons), properties and extensions.
//
// A path of odd width has no OASIS form (OASIS stores half the width as a whole number): it is
// written as the polygon it covers (its outline, the extra unit on its left side). A foundry
// cell copied record for record into GDS (`GdsCell.raw`) is written here from its parsed view:
// every box, polygon, path, text and placement on its own layer and datatype, but not its GDS
// properties, which OASIS keeps elsewhere and nothing here reads.

import { MAX_ARRAY_COPIES, type GdsCell, type GdsLibrary, type GdsRef } from "./gds.ts";

export class OasisError extends Error {}

const MAGIC = "%SEMI-OASIS\r\n";
const REC = {
  PAD: 0, START: 1, END: 2, CELLNAME: 3, CELLNAME_REF: 4, TEXTSTRING: 5, TEXTSTRING_REF: 6, PROPNAME: 7, PROPNAME_REF: 8,
  PROPSTRING: 9, PROPSTRING_REF: 10, LAYERNAME: 11, LAYERNAME_TEXT: 12, CELL_REF: 13, CELL: 14, XYABSOLUTE: 15, XYRELATIVE: 16,
  PLACEMENT: 17, PLACEMENT_X: 18, TEXT: 19, RECTANGLE: 20, POLYGON: 21, PATH: 22, TRAPEZOID: 23, TRAPEZOID_A: 24, TRAPEZOID_B: 25,
  CTRAPEZOID: 26, CIRCLE: 27, PROPERTY: 28, PROPERTY_LAST: 29, XNAME: 30, XNAME_REF: 31, XELEMENT: 32, XGEOMETRY: 33, CBLOCK: 34,
} as const;

// ---------- writer ----------

class Out {
  private buf: number[] = [];
  byte(b: number) {
    this.buf.push(b & 0xff);
  }
  uint(v: number) {
    if (!Number.isInteger(v) || v < 0) throw new OasisError(`OASIS: ${v} is not a whole number of zero or more.`);
    let n = BigInt(v);
    do {
      let b = Number(n & 0x7fn);
      n >>= 7n;
      if (n > 0n) b |= 0x80;
      this.byte(b);
    } while (n > 0n);
  }
  sint(v: number) {
    if (!Number.isInteger(v)) throw new OasisError(`OASIS: ${v} is not a whole number.`);
    const neg = v < 0;
    const a = BigInt(Math.abs(v));
    const n = (a << 1n) | (neg ? 1n : 0n);
    let m = n;
    do {
      let b = Number(m & 0x7fn);
      m >>= 7n;
      if (m > 0n) b |= 0x80;
      this.byte(b);
    } while (m > 0n);
  }
  real(v: number) {
    if (Number.isInteger(v) && v >= 0) {
      this.uint(0);
      this.uint(v);
    } else if (Number.isInteger(v)) {
      this.uint(1);
      this.uint(-v);
    } else {
      this.uint(7);
      const b = new DataView(new ArrayBuffer(8));
      b.setFloat64(0, v, true);
      for (let i = 0; i < 8; i++) this.byte(b.getUint8(i));
    }
  }
  str(s: string) {
    const bytes = new TextEncoder().encode(s);
    this.uint(bytes.length);
    for (const b of bytes) this.byte(b);
  }
  /** A g-delta in its general form (any direction). */
  gdelta(dx: number, dy: number) {
    this.uint(Math.abs(dx) * 4 + (dx < 0 ? 2 : 0) + 1);
    this.sint(dy);
  }
  get length() {
    return this.buf.length;
  }
  bytes() {
    return new Uint8Array(this.buf);
  }
}

const nameOk = (s: string) => /^[\x21-\x7e]+$/.test(s);
const textOk = (s: string) => /^[\x20-\x7e]*$/.test(s);

/** Writes a library as an OASIS file (version 1.0, database unit from the library). */
export function writeOasis(lib: GdsLibrary): Uint8Array {
  const o = new Out();
  for (const ch of MAGIC) o.byte(ch.charCodeAt(0));
  o.byte(REC.START);
  o.str("1.0");
  // Grid steps per micron: one database unit is dbUnit metres.
  o.real(Math.round(1e-6 / lib.dbUnit));
  o.uint(0); // the (empty) name tables are listed here, in START
  for (let i = 0; i < 12; i++) o.uint(0);
  for (const cell of lib.cells) {
    if (!nameOk(cell.name)) throw new OasisError(`OASIS cell names are printable ASCII without spaces: rename "${cell.name}".`);
    o.byte(REC.CELL);
    o.str(cell.name);
    for (const b of cell.boxes ?? []) {
      const x1 = Math.min(b.x1, b.x2), y1 = Math.min(b.y1, b.y2), w = Math.abs(b.x2 - b.x1), h = Math.abs(b.y2 - b.y1);
      o.byte(REC.RECTANGLE);
      o.byte(0b0111_1011); // W H X Y D L
      o.uint(b.layer);
      o.uint(b.datatype);
      o.uint(w);
      o.uint(h);
      o.sint(x1);
      o.sint(y1);
    }
    for (const p of cell.polygons ?? []) {
      const pts = p.points.length > 1 && p.points[0][0] === p.points[p.points.length - 1][0] && p.points[0][1] === p.points[p.points.length - 1][1] ? p.points.slice(0, -1) : p.points;
      if (pts.length < 3) throw new OasisError(`An OASIS polygon in ${cell.name} needs at least 3 points.`);
      o.byte(REC.POLYGON);
      o.byte(0b0011_1011); // P X Y D L
      o.uint(p.layer);
      o.uint(p.datatype);
      o.uint(4); // g-deltas
      o.uint(pts.length - 1);
      for (let i = 1; i < pts.length; i++) o.gdelta(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      o.sint(pts[0][0]);
      o.sint(pts[0][1]);
    }
    for (const p of cell.paths ?? []) {
      if (p.points.length < 2) throw new OasisError(`A path in ${cell.name} needs at least 2 points.`);
      if (p.width % 2) {
        const pts = pathOutline(p.points, p.width, p.pathtype === 2 || p.pathtype === 1);
        o.byte(REC.POLYGON);
        o.byte(0b0011_1011); // P X Y D L
        o.uint(p.layer);
        o.uint(p.datatype);
        o.uint(4); // g-deltas
        o.uint(pts.length - 1);
        for (let i = 1; i < pts.length; i++) o.gdelta(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
        o.sint(pts[0][0]);
        o.sint(pts[0][1]);
        continue;
      }
      const ext = p.pathtype === 2 || p.pathtype === 1 ? 2 : 1; // flush or half-width (round is written as half-width)
      o.byte(REC.PATH);
      o.byte(0b1111_1011); // E W P X Y D L
      o.uint(p.layer);
      o.uint(p.datatype);
      o.uint(p.width / 2);
      o.uint((ext << 2) | ext);
      o.uint(4);
      o.uint(p.points.length - 1);
      for (let i = 1; i < p.points.length; i++) o.gdelta(p.points[i][0] - p.points[i - 1][0], p.points[i][1] - p.points[i - 1][1]);
      o.sint(p.points[0][0]);
      o.sint(p.points[0][1]);
    }
    for (const t of cell.texts ?? []) {
      if (!textOk(t.text)) throw new OasisError(`OASIS text is printable ASCII: change the label "${t.text}" in ${cell.name}.`);
      o.byte(REC.TEXT);
      o.byte(0b0101_1011); // C X Y T L
      o.str(t.text);
      o.uint(t.layer);
      o.uint(t.texttype);
      o.sint(t.x);
      o.sint(t.y);
    }
    for (const r of cell.refs ?? []) {
      const angle = (((r.angle ?? 0) % 360) + 360) % 360;
      const quarter = angle % 90 === 0 && (r.mag === undefined || r.mag === 1);
      if (quarter) {
        o.byte(REC.PLACEMENT);
        o.byte(0b1011_0000 | ((angle / 90) << 1) | (r.reflect ? 1 : 0)); // C X Y AA F
        o.str(r.cell);
      } else {
        o.byte(REC.PLACEMENT_X);
        o.byte(0b1011_0110 | (r.reflect ? 1 : 0)); // C X Y M A F
        o.str(r.cell);
        o.real(r.mag ?? 1);
        o.real(angle);
      }
      o.sint(r.x);
      o.sint(r.y);
    }
  }
  // END: 256 bytes in all, ending with "no validation".
  const pad = 252;
  o.byte(REC.END);
  o.uint(pad);
  for (let i = 0; i < pad; i++) o.byte(0);
  o.uint(0);
  return o.bytes();
}

/**
 * The outline of a path as a polygon (whole database units): `width` across, the left side
 * floor(width/2) and the right side the rest from the centre line, mitred at each bend, ending
 * flush or `extend`ed by half the width past both ends. Repeated points are dropped.
 */
export function pathOutline(points: [number, number][], width: number, extend: boolean): [number, number][] {
  const pts = points.filter((p, i) => i === 0 || p[0] !== points[i - 1][0] || p[1] !== points[i - 1][1]);
  if (pts.length < 2) throw new OasisError("A path needs two different points.");
  const left = Math.floor(width / 2), right = width - left;
  const dir = (a: [number, number], b: [number, number]) => {
    const dx = b[0] - a[0], dy = b[1] - a[1], n = Math.hypot(dx, dy);
    return [dx / n, dy / n] as const;
  };
  const dirs = pts.slice(1).map((p, i) => dir(pts[i], p));
  const ends = pts.map((p) => [p[0], p[1]] as [number, number]);
  if (extend) {
    const [dx0, dy0] = dirs[0], [dx1, dy1] = dirs[dirs.length - 1];
    const h = width / 2;
    ends[0] = [pts[0][0] - dx0 * h, pts[0][1] - dy0 * h];
    const k = ends.length - 1;
    ends[k] = [pts[k][0] + dx1 * h, pts[k][1] + dy1 * h];
  }
  // One side of the path: offset `d` to the left (positive) of the direction of travel.
  const side = (d: number): [number, number][] => {
    const out: [number, number][] = [];
    for (let i = 0; i < ends.length; i++) {
      const a = dirs[Math.max(0, i - 1)], b = dirs[Math.min(dirs.length - 1, i)];
      const na = [-a[1], a[0]], nb = [-b[1], b[0]];
      // Mitre: the point on both offset lines.
      const mx = na[0] + nb[0], my = na[1] + nb[1];
      const dot = mx * nb[0] + my * nb[1];
      const s = Math.abs(dot) < 1e-9 ? 1 : 1 / dot;
      out.push([Math.round(ends[i][0] + mx * s * d), Math.round(ends[i][1] + my * s * d)]);
    }
    return out;
  };
  const l = side(left), r = side(-right).reverse();
  return [...l, ...r];
}

// ---------- RFC 1951 raw deflate inflater (browser + Node) ----------

interface HuffTree {
  left: number[];
  right: number[];
  sym: number[];
}

function buildHuffTree(lengths: number[]): HuffTree {
  const maxBits = lengths.reduce((m, l) => (l > m ? l : m), 0);
  if (maxBits > 15) throw new OasisError("Invalid Huffman code length in compressed OASIS CBLOCK.");
  const blCount = new Int32Array(maxBits + 1);
  for (const l of lengths) if (l > 0) blCount[l]++;
  const nextCode = new Int32Array(maxBits + 1);
  let code = 0;
  for (let b = 1; b <= maxBits; b++) {
    code = (code + blCount[b - 1]) << 1;
    nextCode[b] = code;
  }
  const left = [-1], right = [-1], sym = [-1];
  for (let s = 0; s < lengths.length; s++) {
    const len = lengths[s];
    if (!len) continue;
    const c = nextCode[len]++;
    let node = 0;
    for (let k = len - 1; k >= 0; k--) {
      const bit = (c >>> k) & 1;
      let next = bit ? right[node] : left[node];
      if (next < 0) {
        next = left.length;
        left.push(-1);
        right.push(-1);
        sym.push(-1);
        if (bit) right[node] = next;
        else left[node] = next;
      }
      node = next;
    }
    sym[node] = s;
  }
  return { left, right, sym };
}

const FIXED_LIT_TREE = buildHuffTree(Array.from({ length: 288 }, (_, i) => (i <= 143 ? 8 : i <= 255 ? 9 : i <= 279 ? 7 : 8)));
const FIXED_DIST_TREE = buildHuffTree(Array.from({ length: 32 }, () => 5));
const CL_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const DIST_EXTRA = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13];

function inflateRaw(src: Uint8Array, expectedLength: number): Uint8Array {
  const out = new Uint8Array(expectedLength);
  let outPos = 0;
  let bytePos = 0, bitBuf = 0, bitCnt = 0;
  const bits = (n: number): number => {
    while (bitCnt < n) {
      if (bytePos >= src.length) throw new OasisError("Compressed OASIS CBLOCK is cut short; the file is damaged.");
      bitBuf |= src[bytePos++] << bitCnt;
      bitCnt += 8;
    }
    const v = bitBuf & ((1 << n) - 1);
    bitBuf >>>= n;
    bitCnt -= n;
    return v;
  };
  const decode = (tree: HuffTree): number => {
    let node = 0;
    while (tree.sym[node] < 0) {
      node = bits(1) ? tree.right[node] : tree.left[node];
      if (node < 0) throw new OasisError("Corrupt Huffman stream in compressed OASIS CBLOCK.");
    }
    return tree.sym[node];
  };
  const emit = (b: number) => {
    if (outPos >= expectedLength) throw new OasisError("Compressed OASIS CBLOCK exceeded its declared uncompressed length; the file is damaged.");
    out[outPos++] = b;
  };
  let bfinal = 0;
  do {
    bfinal = bits(1);
    const btype = bits(2);
    if (btype === 0) {
      bitBuf = 0;
      bitCnt = 0;
      if (bytePos + 4 > src.length) throw new OasisError("Compressed OASIS CBLOCK is cut short; the file is damaged.");
      const len = src[bytePos] | (src[bytePos + 1] << 8);
      const nlen = src[bytePos + 2] | (src[bytePos + 3] << 8);
      bytePos += 4;
      if ((len ^ 0xffff) !== nlen) throw new OasisError("Corrupt stored block in compressed OASIS CBLOCK.");
      if (bytePos + len > src.length) throw new OasisError("Compressed OASIS CBLOCK is cut short; the file is damaged.");
      for (let i = 0; i < len; i++) emit(src[bytePos++]);
    } else if (btype === 1 || btype === 2) {
      let litTree = FIXED_LIT_TREE;
      let distTree = FIXED_DIST_TREE;
      if (btype === 2) {
        const hlit = bits(5) + 257;
        const hdist = bits(5) + 1;
        const hclen = bits(4) + 4;
        if (hlit > 286 || hdist > 32) throw new OasisError("Invalid dynamic Huffman table in compressed OASIS CBLOCK.");
        const clLen = new Array<number>(19).fill(0);
        for (let i = 0; i < hclen; i++) clLen[CL_ORDER[i]] = bits(3);
        const clTree = buildHuffTree(clLen);
        const total = hlit + hdist;
        const lens: number[] = [];
        while (lens.length < total) {
          const s = decode(clTree);
          if (s < 16) lens.push(s);
          else {
            const val = s === 16 ? lens[lens.length - 1] : 0;
            if (s === 16 && lens.length === 0) throw new OasisError("Corrupt dynamic Huffman repeat in compressed OASIS CBLOCK.");
            const rep = s === 16 ? 3 + bits(2) : s === 17 ? 3 + bits(3) : 11 + bits(7);
            if (lens.length + rep > total) throw new OasisError("Dynamic Huffman table overflow in compressed OASIS CBLOCK.");
            for (let k = 0; k < rep; k++) lens.push(val);
          }
        }
        litTree = buildHuffTree(lens.slice(0, hlit));
        distTree = buildHuffTree(lens.slice(hlit));
      }
      for (;;) {
        const s = decode(litTree);
        if (s < 256) emit(s);
        else if (s === 256) break;
        else if (s <= 285) {
          const len = LEN_BASE[s - 257] + bits(LEN_EXTRA[s - 257]);
          const ds = decode(distTree);
          if (ds > 29) throw new OasisError("Invalid distance code in compressed OASIS CBLOCK.");
          const dist = DIST_BASE[ds] + bits(DIST_EXTRA[ds]);
          if (dist > outPos) throw new OasisError("Invalid back-reference in compressed OASIS CBLOCK.");
          for (let k = 0; k < len; k++) emit(out[outPos - dist]);
        } else {
          throw new OasisError("Invalid length symbol in compressed OASIS CBLOCK.");
        }
      }
    } else {
      throw new OasisError("Reserved deflate block type in compressed OASIS CBLOCK.");
    }
  } while (!bfinal);
  if (outPos !== expectedLength) {
    throw new OasisError(`Compressed OASIS CBLOCK unpacked to ${outPos} bytes instead of ${expectedLength}; the file is damaged.`);
  }
  return out;
}

// ---------- reader ----------

class In {
  private frames: { b: Uint8Array; pos: number }[];
  constructor(b: Uint8Array, start = 0) {
    this.frames = [{ b, pos: start }];
  }
  push(b: Uint8Array) {
    if (b.length > 0) this.frames.push({ b, pos: 0 });
  }
  private popDone() {
    while (this.frames.length > 1 && this.frames[this.frames.length - 1].pos >= this.frames[this.frames.length - 1].b.length) {
      this.frames.pop();
    }
  }
  get done() {
    this.popDone();
    const top = this.frames[this.frames.length - 1];
    return top.pos >= top.b.length;
  }
  byte(): number {
    this.popDone();
    const top = this.frames[this.frames.length - 1];
    if (top.pos >= top.b.length) throw new OasisError("The OASIS file ends in the middle of a record. It is cut short; write it again.");
    return top.b[top.pos++];
  }
  uintBig(): bigint {
    let v = 0n, shift = 0n;
    for (;;) {
      const b = this.byte();
      v |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return v;
      shift += 7n;
      if (shift > 70n) throw new OasisError("An OASIS integer is too long. The file is damaged.");
    }
  }
  uint(): number {
    return Number(this.uintBig());
  }
  sint(): number {
    const v = this.uintBig();
    const mag = Number(v >> 1n);
    return v & 1n ? -mag : mag;
  }
  real(): number {
    const t = this.uint();
    switch (t) {
      case 0: return this.uint();
      case 1: return -this.uint();
      case 2: return 1 / this.uint();
      case 3: return -1 / this.uint();
      case 4: { const a = this.uint(); return a / this.uint(); }
      case 5: { const a = this.uint(); return -a / this.uint(); }
      case 6: { const raw = this.bytesOf(4); return new DataView(raw.buffer, raw.byteOffset, 4).getFloat32(0, true); }
      case 7: { const raw = this.bytesOf(8); return new DataView(raw.buffer, raw.byteOffset, 8).getFloat64(0, true); }
      default: throw new OasisError(`Unknown OASIS real type ${t}. The file is damaged.`);
    }
  }
  bytesOf(n: number): Uint8Array {
    if (n === 0) return new Uint8Array(0);
    this.popDone();
    // A length past what the file holds (a damaged varint) is said, not allocated.
    if (!(n <= this.frames.reduce((sum, f) => sum + f.b.length - f.pos, 0))) throw new OasisError(`An OASIS record asks for ${n} bytes, more than the file holds. The file is damaged.`);
    const top = this.frames[this.frames.length - 1];
    if (top.pos + n <= top.b.length) {
      const out = top.b.subarray(top.pos, top.pos + n);
      top.pos += n;
      return out;
    }
    const out = new Uint8Array(n);
    for (let i = 0; i < n; i++) out[i] = this.byte();
    return out;
  }
  str(): string {
    return new TextDecoder().decode(this.bytesOf(this.uint()));
  }
  gdelta(): [number, number] {
    const u = this.uint();
    if (u & 1) {
      const x = (u >> 2) * (u & 2 ? -1 : 1);
      return [x, this.sint()];
    }
    const dir = (u >> 1) & 7, m = Math.floor(u / 16);
    return ([[m, 0], [0, m], [-m, 0], [0, -m], [m, m], [-m, m], [-m, -m], [m, -m]] as [number, number][])[dir];
  }
}

type Pt = [number, number];

function readPointList(r: In, polygon: boolean): Pt[] {
  const type = r.uint();
  const n = r.uint();
  const d: Pt[] = [];
  if (type === 0 || type === 1) {
    for (let i = 0; i < n; i++) {
      const v = r.sint();
      const horizontal = (i % 2 === 0) === (type === 0);
      d.push(horizontal ? [v, 0] : [0, v]);
    }
  } else if (type === 2) {
    for (let i = 0; i < n; i++) {
      const u = r.uint(), m = Math.floor(u / 4);
      d.push(([[m, 0], [0, m], [-m, 0], [0, -m]] as Pt[])[u & 3]);
    }
  } else if (type === 3) {
    for (let i = 0; i < n; i++) {
      const u = r.uint(), m = Math.floor(u / 8);
      d.push(([[m, 0], [0, m], [-m, 0], [0, -m], [m, m], [-m, m], [-m, -m], [m, -m]] as Pt[])[u & 7]);
    }
  } else if (type === 4) {
    for (let i = 0; i < n; i++) d.push(r.gdelta());
  } else if (type === 5) {
    let px = 0, py = 0;
    for (let i = 0; i < n; i++) {
      const [x, y] = r.gdelta();
      px += x;
      py += y;
      d.push([px, py]);
    }
  } else throw new OasisError(`Unknown OASIS point-list type ${type}. The file is damaged.`);
  const pts: Pt[] = [[0, 0]];
  for (const [x, y] of d) {
    const [lx, ly] = pts[pts.length - 1];
    pts.push([lx + x, ly + y]);
  }
  // A Manhattan polygon list leaves out the last step back in line with the start.
  if (polygon && (type === 0 || type === 1)) {
    const [lx, ly] = pts[pts.length - 1];
    if (lx !== 0 && ly !== 0) pts.push((n % 2 === 0) === (type === 0) ? [0, ly] : [lx, 0]);
  }
  return pts;
}

/** Offsets a repetition places copies at (the element itself is at the first, 0,0). */
function readRepetition(r: In, last: Pt[] | null): Pt[] {
  const type = r.uint();
  const grid = (nx: number, ny: number, ax: Pt, ay: Pt) => {
    // Each copy becomes a shape or placement: a 40-byte record must not ask for ten billion.
    if (!(nx * ny <= MAX_ARRAY_COPIES)) throw new OasisError(`An OASIS repetition has ${nx} × ${ny} copies, more than the ${MAX_ARRAY_COPIES.toLocaleString("en-US")} this reader expands in one. Check the file, or flatten that array in KLayout and read it again.`);
    const out: Pt[] = [];
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) out.push([i * ax[0] + j * ay[0], i * ax[1] + j * ay[1]]);
    return out;
  };
  const runs = (n: number, step: () => Pt) => {
    const out: Pt[] = [[0, 0]];
    for (let i = 0; i < n; i++) {
      const [dx, dy] = step();
      const [lx, ly] = out[out.length - 1];
      out.push([lx + dx, ly + dy]);
    }
    return out;
  };
  switch (type) {
    case 0:
      if (!last) throw new OasisError("An OASIS repetition repeats the previous one, but there is none. The file is damaged.");
      return last;
    case 1: { const nx = r.uint() + 2, ny = r.uint() + 2, sx = r.uint(), sy = r.uint(); return grid(nx, ny, [sx, 0], [0, sy]); }
    case 2: { const nx = r.uint() + 2, sx = r.uint(); return grid(nx, 1, [sx, 0], [0, 0]); }
    case 3: { const ny = r.uint() + 2, sy = r.uint(); return grid(1, ny, [0, 0], [0, sy]); }
    case 4: { const n = r.uint() + 1; return runs(n, () => [r.uint(), 0]); }
    case 5: { const n = r.uint() + 1, g = r.uint(); return runs(n, () => [r.uint() * g, 0]); }
    case 6: { const n = r.uint() + 1; return runs(n, () => [0, r.uint()]); }
    case 7: { const n = r.uint() + 1, g = r.uint(); return runs(n, () => [0, r.uint() * g]); }
    case 8: { const n = r.uint() + 2, m = r.uint() + 2, a = r.gdelta(), b = r.gdelta(); return grid(n, m, a, b); }
    case 9: { const n = r.uint() + 2, a = r.gdelta(); return grid(n, 1, a, [0, 0]); }
    case 10: { const n = r.uint() + 1; return runs(n, () => r.gdelta()); }
    case 11: { const n = r.uint() + 1, g = r.uint(); return runs(n, () => { const [x, y] = r.gdelta(); return [x * g, y * g]; }); }
    default: throw new OasisError(`Unknown OASIS repetition type ${type}. The file is damaged.`);
  }
}

function skipInterval(r: In) {
  const t = r.uint();
  if (t === 0) return;
  if (t <= 3) r.uint();
  else if (t === 4) {
    r.uint();
    r.uint();
  } else throw new OasisError(`Unknown OASIS interval type ${t}. The file is damaged.`);
}

function skipPropertyValue(r: In) {
  const t = r.uint();
  if (t <= 7) {
    // a real, its type already read: put it back by reading the rest
    if (t === 0 || t === 1 || t === 2 || t === 3) r.uint();
    else if (t === 4 || t === 5) {
      r.uint();
      r.uint();
    } else r.bytesOf(t === 6 ? 4 : 8);
  } else if (t === 8) r.uint();
  else if (t === 9) r.sint();
  else if (t <= 12) r.bytesOf(r.uint());
  else if (t <= 15) r.uint();
  else throw new OasisError(`Unknown OASIS property value type ${t}. The file is damaged.`);
}

function ctrapezoidPoints(ct: number, w: number, h: number): Pt[] {
  switch (ct) {
    case 0: return [[0, 0], [w, 0], [w - h, h], [0, h]];
    case 1: return [[0, 0], [w - h, 0], [w, h], [0, h]];
    case 2: return [[0, 0], [w, 0], [w, h], [h, h]];
    case 3: return [[h, 0], [w, 0], [w, h], [0, h]];
    case 4: return [[0, 0], [w, 0], [w - h, h], [h, h]];
    case 5: return [[h, 0], [w - h, 0], [w, h], [0, h]];
    case 6: return [[0, 0], [w - h, 0], [w, h], [h, h]];
    case 7: return [[h, 0], [w, 0], [w - h, h], [0, h]];
    case 8: return [[0, 0], [w, 0], [w, h - w], [0, h]];
    case 9: return [[0, 0], [w, 0], [w, h], [0, h - w]];
    case 10: return [[0, 0], [w, w], [w, h], [0, h]];
    case 11: return [[0, w], [w, 0], [w, h], [0, h]];
    case 12: return [[0, 0], [w, w], [w, h - w], [0, h]];
    case 13: return [[0, w], [w, 0], [w, h], [0, h - w]];
    case 14: return [[0, 0], [w, w], [w, h], [0, h - w]];
    case 15: return [[0, w], [w, 0], [w, h - w], [0, h]];
    case 16: return [[0, 0], [w, 0], [0, w]];
    case 17: return [[0, 0], [w, w], [0, w]];
    case 18: return [[0, 0], [w, 0], [w, w]];
    case 19: return [[w, 0], [w, w], [0, w]];
    case 20: return [[0, 0], [w, 0], [Math.round(w / 2), Math.round(w / 2)]];
    case 21: return [[0, Math.round(w / 2)], [Math.round(w / 2), 0], [w, Math.round(w / 2)]];
    case 22: return [[0, 0], [Math.round(h / 2), Math.round(h / 2)], [0, h]];
    case 23: return [[0, Math.round(h / 2)], [Math.round(h / 2), 0], [Math.round(h / 2), h]];
    case 24: return [[0, 0], [w, 0], [w, h], [0, h]];
    case 25: return [[0, 0], [w, 0], [w, w], [0, w]];
    default: throw new OasisError(`Unknown OASIS ctrapezoid type ${ct}. The file is damaged.`);
  }
}

/** Reads an OASIS file into a library (database unit from the file, user unit 1 µm). */
export function readOasis(bytes: Uint8Array): GdsLibrary {
  const head = new TextDecoder().decode(bytes.subarray(0, MAGIC.length));
  if (head !== MAGIC) throw new OasisError("This is not an OASIS file (it does not start with %SEMI-OASIS). Choose a .oas file.");
  const r = new In(bytes, MAGIC.length);
  if (r.byte() !== REC.START) throw new OasisError("The OASIS file has no START record. The file is damaged.");
  r.str();
  const unit = r.real();
  const offsetFlag = r.uint();
  if (offsetFlag === 0) for (let i = 0; i < 12; i++) r.uint();
  const cellNames = new Map<number, string>();
  const textStrings = new Map<number, string>();
  let nextCellName = 0, nextText = 0;
  const cells: (GdsCell & { _ref?: number })[] = [];
  const pendingRefs: { r: GdsRef & { _ref?: number } }[] = [];
  type RefText = { layer: number; texttype: number; x: number; y: number; text: string; _ref?: number };
  const pendingTexts: { t: RefText }[] = [];
  let cell: (GdsCell & { _ref?: number }) | null = null;
  // Modal variables
  let m: Record<string, unknown> = {};
  const reset = () => {
    m = { absolute: true, gx: 0, gy: 0, px: 0, py: 0, tx: 0, ty: 0 };
  };
  reset();
  const need = <T>(k: string, what: string): T => {
    if (m[k] === undefined) throw new OasisError(`An OASIS ${what} leaves out a value no earlier record gave. The file is damaged.`);
    return m[k] as T;
  };
  const coord = (kx: string, ky: string, hasX: boolean, hasY: boolean) => {
    if (hasX) m[kx] = (m.absolute ? 0 : (m[kx] as number)) + r.sint();
    if (hasY) m[ky] = (m.absolute ? 0 : (m[ky] as number)) + r.sint();
    return [m[kx] as number, m[ky] as number] as Pt;
  };
  const rep = (has: boolean): Pt[] => {
    if (!has) return [[0, 0]];
    const out = readRepetition(r, (m.rep as Pt[]) ?? null);
    m.rep = out;
    return out;
  };
  const inCell = (what: string) => {
    if (!cell) throw new OasisError(`An OASIS ${what} comes before any CELL. The file is damaged.`);
    return cell;
  };
  for (;;) {
    const id = r.byte();
    switch (id) {
      case REC.PAD:
        break;
      case REC.END: {
        // Resolve names given by reference number (tables may come after their use).
        for (const c of cells) if (c._ref !== undefined) c.name = cellNames.get(c._ref) ?? (() => { throw new OasisError(`OASIS cell number ${c._ref} has no name. The file is damaged.`); })();
        for (const { r: p } of pendingRefs) if (p._ref !== undefined) p.cell = cellNames.get(p._ref) ?? (() => { throw new OasisError(`An OASIS placement names cell number ${p._ref}, which has no name. The file is damaged.`); })();
        for (const { t } of pendingTexts) if (t._ref !== undefined) t.text = textStrings.get(t._ref) ?? "";
        for (const c of cells) {
          delete c._ref;
          for (const p of c.refs ?? []) delete (p as { _ref?: number })._ref;
          for (const t of c.texts ?? []) delete (t as { _ref?: number })._ref;
        }
        return { name: "oasis", userUnit: 1 / unit, dbUnit: 1 / (unit * 1e6), cells };
      }
      case REC.CELLNAME: cellNames.set(nextCellName++, r.str()); break;
      case REC.CELLNAME_REF: { const s = r.str(); cellNames.set(r.uint(), s); break; }
      case REC.TEXTSTRING: textStrings.set(nextText++, r.str()); break;
      case REC.TEXTSTRING_REF: { const s = r.str(); textStrings.set(r.uint(), s); break; }
      case REC.PROPNAME: r.str(); break;
      case REC.PROPNAME_REF: r.str(); r.uint(); break;
      case REC.PROPSTRING: r.str(); break;
      case REC.PROPSTRING_REF: r.str(); r.uint(); break;
      case REC.LAYERNAME: case REC.LAYERNAME_TEXT: r.str(); skipInterval(r); skipInterval(r); break;
      case REC.CELL_REF: case REC.CELL: {
        cell = { name: "", boxes: [], polygons: [], paths: [], texts: [], refs: [] };
        if (id === REC.CELL_REF) cell._ref = r.uint();
        else cell.name = r.str();
        cells.push(cell);
        reset();
        break;
      }
      case REC.XYABSOLUTE: m.absolute = true; break;
      case REC.XYRELATIVE: m.absolute = false; break;
      case REC.PLACEMENT: case REC.PLACEMENT_X: {
        const c = inCell("placement");
        const info = r.byte();
        let ref: number | undefined;
        if (info & 0x80) {
          if (info & 0x40) ref = r.uint();
          else m.pcell = r.str();
          m.pcellRef = ref;
          if (ref === undefined) delete m.pcellRef;
        }
        let mag = 1, angle = 0;
        if (id === REC.PLACEMENT_X) {
          if (info & 0x04) mag = r.real();
          if (info & 0x02) angle = r.real();
        } else angle = ((info >> 1) & 3) * 90;
        const [x, y] = coord("px", "py", !!(info & 0x20), !!(info & 0x10));
        for (const [dx, dy] of rep(!!(info & 0x08))) {
          const p: GdsRef & { _ref?: number } = { cell: (m.pcell as string) ?? "", x: x + dx, y: y + dy, ...(angle ? { angle } : {}), ...(mag !== 1 ? { mag } : {}), ...(info & 1 ? { reflect: true } : {}) };
          if (m.pcellRef !== undefined) p._ref = m.pcellRef as number;
          else if (m.pcell === undefined) throw new OasisError("An OASIS placement names no cell. The file is damaged.");
          c.refs!.push(p);
          pendingRefs.push({ r: p });
        }
        break;
      }
      case REC.TEXT: {
        const c = inCell("text");
        const info = r.byte();
        if (info & 0x40) {
          if (info & 0x20) {
            m.textRef = r.uint();
            delete m.text;
          } else {
            m.text = r.str();
            delete m.textRef;
          }
        }
        if (info & 0x01) m.textlayer = r.uint();
        if (info & 0x02) m.texttype = r.uint();
        const [x, y] = coord("tx", "ty", !!(info & 0x10), !!(info & 0x08));
        for (const [dx, dy] of rep(!!(info & 0x04))) {
          const t: RefText = { layer: need<number>("textlayer", "text"), texttype: need<number>("texttype", "text"), x: x + dx, y: y + dy, text: (m.text as string) ?? "" };
          if (m.textRef !== undefined) t._ref = m.textRef as number;
          c.texts!.push(t);
          pendingTexts.push({ t });
        }
        break;
      }
      case REC.RECTANGLE: {
        const c = inCell("rectangle");
        const info = r.byte();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        if (info & 0x40) m.w = r.uint();
        if (info & 0x20) m.h = r.uint();
        if (info & 0x80) m.h = m.w;
        const [x, y] = coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        const w = need<number>("w", "rectangle"), h = need<number>("h", "rectangle");
        for (const [dx, dy] of rep(!!(info & 0x04))) c.boxes!.push({ layer: need("layer", "rectangle"), datatype: need("datatype", "rectangle"), x1: x + dx, y1: y + dy, x2: x + dx + w, y2: y + dy + h });
        break;
      }
      case REC.POLYGON: {
        const c = inCell("polygon");
        const info = r.byte();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        if (info & 0x20) m.poly = readPointList(r, true);
        const [x, y] = coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        const pts = need<Pt[]>("poly", "polygon");
        for (const [dx, dy] of rep(!!(info & 0x04))) c.polygons!.push({ layer: need("layer", "polygon"), datatype: need("datatype", "polygon"), points: pts.map(([px, py]) => [px + x + dx, py + y + dy] as Pt) });
        break;
      }
      case REC.PATH: {
        const c = inCell("path");
        const info = r.byte();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        if (info & 0x40) m.hw = r.uint();
        if (info & 0x80) {
          const e = r.uint();
          const s = (e >> 2) & 3, en = e & 3;
          if (s === 3) m.se = r.sint();
          else if (s) m.se = s === 1 ? 0 : "hw";
          if (en === 3) m.ee = r.sint();
          else if (en) m.ee = en === 1 ? 0 : "hw";
        }
        if (info & 0x20) m.ppath = readPointList(r, false);
        const [x, y] = coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        const hw = need<number>("hw", "path");
        const pts = need<Pt[]>("ppath", "path");
        const extOf = (v: unknown) => (v === "hw" ? hw : typeof v === "number" ? v : 0);
        const se = extOf(m.se), ee = extOf(m.ee);
        for (const [dx, dy] of rep(!!(info & 0x04))) {
          const abs = pts.map(([px, py]) => [px + x + dx, py + y + dy] as Pt);
          const flushBoth = se === 0 && ee === 0, half = se === hw && ee === hw;
          if (flushBoth || half) c.paths!.push({ layer: need("layer", "path"), datatype: need("datatype", "path"), width: 2 * hw, ...(half ? { pathtype: 2 as const } : {}), points: abs });
          else {
            // Other extensions: lengthen the end segments by hand and write it flush.
            const ext = (a: Pt, b: Pt, e: number): Pt => { const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1; return [Math.round(a[0] - ((b[0] - a[0]) / L) * e), Math.round(a[1] - ((b[1] - a[1]) / L) * e)]; };
            const q = [...abs];
            q[0] = ext(abs[0], abs[1], se);
            q[q.length - 1] = ext(abs[abs.length - 1], abs[abs.length - 2], ee);
            c.paths!.push({ layer: need("layer", "path"), datatype: need("datatype", "path"), width: 2 * hw, points: q });
          }
        }
        break;
      }
      case REC.TRAPEZOID: case REC.TRAPEZOID_A: case REC.TRAPEZOID_B: {
        const c = inCell("trapezoid");
        const info = r.byte();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        if (info & 0x40) m.w = r.uint();
        if (info & 0x20) m.h = r.uint();
        const da = id === REC.TRAPEZOID_B ? 0 : r.sint(), db = id === REC.TRAPEZOID_A ? 0 : r.sint();
        const [x, y] = coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        const w = need<number>("w", "trapezoid"), h = need<number>("h", "trapezoid");
        const vertical = !!(info & 0x80);
        const shape: Pt[] = vertical
          ? [[0, Math.max(0, da)], [w, Math.max(0, -da)], [w, h - Math.max(0, -db)], [0, h - Math.max(0, db)]]
          : [[Math.max(0, da), h], [Math.max(0, -da), 0], [w - Math.max(0, -db), 0], [w - Math.max(0, db), h]];
        for (const [dx, dy] of rep(!!(info & 0x04))) c.polygons!.push({ layer: need("layer", "trapezoid"), datatype: need("datatype", "trapezoid"), points: shape.map(([px, py]) => [px + x + dx, py + y + dy] as Pt) });
        break;
      }
      case REC.CTRAPEZOID: {
        const c = inCell("trapezoid");
        const info = r.byte();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        if (info & 0x80) m.ct = r.uint();
        if (info & 0x40) m.w = r.uint();
        if (info & 0x20) m.h = r.uint();
        const [x, y] = coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        const ct = need<number>("ct", "trapezoid");
        const w = ct === 22 || ct === 23 ? (m.w as number | undefined) ?? 0 : need<number>("w", "trapezoid");
        const h = (ct >= 16 && ct <= 21) || ct === 25 ? w : need<number>("h", "trapezoid");
        const shape = ctrapezoidPoints(ct, w, h);
        for (const [dx, dy] of rep(!!(info & 0x04))) c.polygons!.push({ layer: need("layer", "trapezoid"), datatype: need("datatype", "trapezoid"), points: shape.map(([px, py]) => [px + x + dx, py + y + dy] as Pt) });
        break;
      }
      case REC.CIRCLE: {
        const c = inCell("circle");
        const info = r.byte();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        if (info & 0x20) m.radius = r.uint();
        const [x, y] = coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        const rad = need<number>("radius", "circle");
        const ring: Pt[] = Array.from({ length: 32 }, (_, k) => [Math.round(rad * Math.cos((k * Math.PI) / 16)), Math.round(rad * Math.sin((k * Math.PI) / 16))]);
        for (const [dx, dy] of rep(!!(info & 0x04))) c.polygons!.push({ layer: need("layer", "circle"), datatype: need("datatype", "circle"), points: ring.map(([px, py]) => [px + x + dx, py + y + dy] as Pt) });
        break;
      }
      case REC.PROPERTY: {
        const info = r.byte();
        if (info & 0x04) {
          if (info & 0x02) r.uint();
          else r.str();
        }
        if (!(info & 0x08)) {
          let n = info >> 4;
          if (n === 15) n = r.uint();
          for (let i = 0; i < n; i++) skipPropertyValue(r);
        }
        break;
      }
      case REC.PROPERTY_LAST: break;
      case REC.XNAME: r.uint(); r.str(); break;
      case REC.XNAME_REF: r.uint(); r.str(); r.uint(); break;
      case REC.XELEMENT: r.uint(); r.str(); break;
      case REC.XGEOMETRY: {
        const info = r.byte();
        r.uint();
        if (info & 0x01) m.layer = r.uint();
        if (info & 0x02) m.datatype = r.uint();
        r.str();
        coord("gx", "gy", !!(info & 0x10), !!(info & 0x08));
        rep(!!(info & 0x04));
        break;
      }
      case REC.CBLOCK: {
        const compType = r.uint();
        if (compType !== 0) {
          throw new OasisError(`Unsupported OASIS CBLOCK compression type ${compType}. Save the file uncompressed or with RFC 1951 deflate (type 0).`);
        }
        const uncompCount = r.uint();
        const compCount = r.uint();
        // Deflate expands at most about 1032 to 1: a larger count is a damaged block, not one to allocate.
        if (!(uncompCount <= compCount * 1032 + 1024)) throw new OasisError(`An OASIS CBLOCK says ${compCount} bytes expand to ${uncompCount}, more than deflate can. The file is damaged.`);
        const compBytes = r.bytesOf(compCount);
        r.push(inflateRaw(compBytes, uncompCount));
        break;
      }
      default:
        throw new OasisError(`Unknown OASIS record ${id}. The file is damaged, or uses a newer version of the format.`);
    }
    if (r.done) throw new OasisError("The OASIS file has no END record. It is cut short; write it again.");
  }
}

/** True for bytes that start like an OASIS file. */
export const isOasis = (bytes: Uint8Array) => new TextDecoder().decode(bytes.subarray(0, MAGIC.length)) === MAGIC;
