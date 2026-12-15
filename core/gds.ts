// GDSII stream format: a spec-compliant binary writer and reader.
// Pure: runs in the UI, in Node and in Tauri. No PDK knowledge lives here.
//
// A GDSII file is a sequence of records: a 2-byte big-endian length (header included),
// a 1-byte record type and a 1-byte data type, followed by the payload. Reals are the
// IBM System/360 8-byte "excess-64" hexadecimal floating point format.

/** A GDS layer / datatype pair. */
export interface GdsLayer {
  layer: number;
  datatype: number;
}

/** A closed polygon (BOUNDARY). Points are in database units; the closing point is implied. */
export interface GdsPolygon extends GdsLayer {
  points: [number, number][];
}

/** An axis-aligned rectangle; written as a 5-point BOUNDARY. */
export interface GdsBox extends GdsLayer {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** A wire (PATH) of the given width along its centre line. */
export interface GdsPath extends GdsLayer {
  width: number;
  /** 0 = flush, 1 = round, 2 = half-width extension. */
  pathtype?: 0 | 1 | 2;
  points: [number, number][];
}

/** A text label (TEXT). */
export interface GdsText {
  layer: number;
  texttype: number;
  x: number;
  y: number;
  text: string;
  mag?: number;
}

/** A placement of another cell (SREF). Angle in degrees, counter-clockwise. */
export interface GdsRef {
  cell: string;
  x: number;
  y: number;
  angle?: number;
  mag?: number;
  /** Mirror about the x axis before rotation. */
  reflect?: boolean;
}

export interface GdsCell {
  name: string;
  boxes?: GdsBox[];
  polygons?: GdsPolygon[];
  paths?: GdsPath[];
  texts?: GdsText[];
  refs?: GdsRef[];
  /**
   * The structure exactly as another GDS file holds it (its records from BGNSTR to ENDSTR):
   * `writeGds` copies these bytes instead of writing the fields above, so a foundry cell keeps
   * every layer, datatype, property and array it has. The fields above are its parsed view.
   */
  raw?: Uint8Array;
}

export interface GdsLibrary {
  name: string;
  /** Size of a database unit in user units (e.g. 0.001 for 1 nm when the user unit is 1 µm). */
  userUnit: number;
  /** Size of a database unit in metres (e.g. 1e-9). */
  dbUnit: number;
  cells: GdsCell[];
  /** Modification time written into BGNLIB / BGNSTR. */
  modified?: Date;
}

// ---------- record types ----------

export const GDS_RECORD = {
  HEADER: 0x00,
  BGNLIB: 0x01,
  LIBNAME: 0x02,
  UNITS: 0x03,
  ENDLIB: 0x04,
  BGNSTR: 0x05,
  STRNAME: 0x06,
  ENDSTR: 0x07,
  BOUNDARY: 0x08,
  PATH: 0x09,
  SREF: 0x0a,
  AREF: 0x0b,
  TEXT: 0x0c,
  LAYER: 0x0d,
  DATATYPE: 0x0e,
  WIDTH: 0x0f,
  XY: 0x10,
  ENDEL: 0x11,
  SNAME: 0x12,
  COLROW: 0x13,
  NODE: 0x15,
  TEXTTYPE: 0x16,
  PRESENTATION: 0x17,
  STRING: 0x19,
  STRANS: 0x1a,
  MAG: 0x1b,
  ANGLE: 0x1c,
  PATHTYPE: 0x21,
  BOX: 0x2d,
  BOXTYPE: 0x2e,
} as const;

const DT_NONE = 0x00;
const DT_BITARRAY = 0x01;
const DT_INT16 = 0x02;
const DT_INT32 = 0x03;
const DT_REAL8 = 0x05;
const DT_ASCII = 0x06;

// ---------- excess-64 reals ----------

const TWO56 = 2n ** 56n;

/** IEEE 754 double -> 8-byte GDSII excess-64 real. */
export function toGdsReal(value: number): Uint8Array {
  const out = new Uint8Array(8);
  if (value === 0 || !Number.isFinite(value)) return out;
  const sign = value < 0 ? 0x80 : 0;
  let v = Math.abs(value);
  let exp = 0;
  while (v >= 1) {
    v /= 16;
    exp++;
  }
  while (v < 1 / 16) {
    v *= 16;
    exp--;
  }
  // v is in [1/16, 1): its 53-bit mantissa times 2^56 is an exact integer.
  let mant = BigInt(Math.round(v * 2 ** 56));
  if (mant >= TWO56) {
    mant >>= 4n;
    exp++;
  }
  if (exp + 64 > 127) throw new Error(`GDSII real out of range: ${value}`);
  if (exp + 64 < 0) return out;
  out[0] = sign | (exp + 64);
  for (let i = 7; i >= 1; i--) {
    out[i] = Number(mant & 0xffn);
    mant >>= 8n;
  }
  return out;
}

/** 8-byte GDSII excess-64 real -> IEEE 754 double. */
export function fromGdsReal(bytes: Uint8Array, offset = 0): number {
  const b0 = bytes[offset];
  const sign = b0 & 0x80 ? -1 : 1;
  const exp = (b0 & 0x7f) - 64;
  let mant = 0n;
  for (let i = 1; i < 8; i++) mant = (mant << 8n) | BigInt(bytes[offset + i]);
  if (mant === 0n) return 0;
  return sign * (Number(mant) / 2 ** 56) * 16 ** exp;
}

// ---------- writer ----------

class Writer {
  chunks: Uint8Array[] = [];
  size = 0;

  record(type: number, dataType: number, payload: Uint8Array = new Uint8Array(0)) {
    const len = 4 + payload.length;
    if (len > 0xffff) throw new Error(`GDSII record too long (${len} bytes)`);
    const head = new Uint8Array(4);
    head[0] = (len >> 8) & 0xff;
    head[1] = len & 0xff;
    head[2] = type;
    head[3] = dataType;
    this.chunks.push(head, payload);
    this.size += len;
  }

  int16(type: number, values: number[]) {
    const p = new Uint8Array(values.length * 2);
    const dv = new DataView(p.buffer);
    values.forEach((v, i) => dv.setInt16(i * 2, v));
    this.record(type, DT_INT16, p);
  }

  int32(type: number, values: number[]) {
    const p = new Uint8Array(values.length * 4);
    const dv = new DataView(p.buffer);
    values.forEach((v, i) => dv.setInt32(i * 4, Math.round(v)));
    this.record(type, DT_INT32, p);
  }

  real8(type: number, values: number[]) {
    const p = new Uint8Array(values.length * 8);
    values.forEach((v, i) => p.set(toGdsReal(v), i * 8));
    this.record(type, DT_REAL8, p);
  }

  ascii(type: number, s: string) {
    const clean = s.replace(/[^\x20-\x7e]/g, "_");
    const len = clean.length + (clean.length % 2);
    const p = new Uint8Array(len);
    for (let i = 0; i < clean.length; i++) p[i] = clean.charCodeAt(i);
    this.record(type, DT_ASCII, p);
  }

  bits(type: number, value: number) {
    const p = new Uint8Array(2);
    p[0] = (value >> 8) & 0xff;
    p[1] = value & 0xff;
    this.record(type, DT_BITARRAY, p);
  }

  bytes(): Uint8Array {
    const out = new Uint8Array(this.size);
    let at = 0;
    for (const c of this.chunks) {
      out.set(c, at);
      at += c.length;
    }
    return out;
  }
}

function dateWords(d: Date): number[] {
  return [d.getFullYear(), d.getMonth() + 1, d.getDate(), d.getHours(), d.getMinutes(), d.getSeconds()];
}

/** Boxes are 5-point closed boundaries, polygons are closed on write. */
function closed(points: [number, number][]): [number, number][] {
  if (points.length === 0) return points;
  const [fx, fy] = points[0];
  const [lx, ly] = points[points.length - 1];
  return fx === lx && fy === ly ? points : [...points, [fx, fy]];
}

export function boxPoints(b: { x1: number; y1: number; x2: number; y2: number }): [number, number][] {
  const x1 = Math.min(b.x1, b.x2);
  const x2 = Math.max(b.x1, b.x2);
  const y1 = Math.min(b.y1, b.y2);
  const y2 = Math.max(b.y1, b.y2);
  return [[x1, y1], [x2, y1], [x2, y2], [x1, y2], [x1, y1]];
}

/** Writes a library as a GDSII stream (release 600). */
export function writeGds(lib: GdsLibrary): Uint8Array {
  const w = new Writer();
  const when = dateWords(lib.modified ?? new Date());
  w.int16(GDS_RECORD.HEADER, [600]);
  w.int16(GDS_RECORD.BGNLIB, [...when, ...when]);
  w.ascii(GDS_RECORD.LIBNAME, lib.name);
  w.real8(GDS_RECORD.UNITS, [lib.userUnit, lib.dbUnit]);
  for (const cell of lib.cells) {
    if (cell.raw) {
      w.chunks.push(cell.raw);
      w.size += cell.raw.length;
      continue;
    }
    w.int16(GDS_RECORD.BGNSTR, [...when, ...when]);
    w.ascii(GDS_RECORD.STRNAME, cell.name);
    const boundary = (layer: number, datatype: number, pts: [number, number][]) => {
      const ring = closed(pts);
      if (ring.length < 4) throw new Error(`GDSII boundary in ${cell.name} needs at least 3 distinct points`);
      if (ring.length > 8191) throw new Error(`GDSII boundary in ${cell.name} has more than 8190 points`);
      w.record(GDS_RECORD.BOUNDARY, DT_NONE);
      w.int16(GDS_RECORD.LAYER, [layer]);
      w.int16(GDS_RECORD.DATATYPE, [datatype]);
      w.int32(GDS_RECORD.XY, ring.flat());
      w.record(GDS_RECORD.ENDEL, DT_NONE);
    };
    // Texts first: Magic reads a text that follows a pin boundary as that pin's port label, so a
    // net name written after the cell's last pin box would come back as a port (an internal
    // net's label would become a pin of the cell).
    for (const t of cell.texts ?? []) {
      w.record(GDS_RECORD.TEXT, DT_NONE);
      w.int16(GDS_RECORD.LAYER, [t.layer]);
      w.int16(GDS_RECORD.TEXTTYPE, [t.texttype]);
      w.bits(GDS_RECORD.PRESENTATION, 0x0005); // middle-centre anchor
      if (t.mag !== undefined) {
        w.bits(GDS_RECORD.STRANS, 0);
        w.real8(GDS_RECORD.MAG, [t.mag]);
      }
      w.int32(GDS_RECORD.XY, [t.x, t.y]);
      w.ascii(GDS_RECORD.STRING, t.text);
      w.record(GDS_RECORD.ENDEL, DT_NONE);
    }
    for (const b of cell.boxes ?? []) boundary(b.layer, b.datatype, boxPoints(b));
    for (const p of cell.polygons ?? []) boundary(p.layer, p.datatype, p.points);
    for (const p of cell.paths ?? []) {
      w.record(GDS_RECORD.PATH, DT_NONE);
      w.int16(GDS_RECORD.LAYER, [p.layer]);
      w.int16(GDS_RECORD.DATATYPE, [p.datatype]);
      if (p.pathtype !== undefined) w.int16(GDS_RECORD.PATHTYPE, [p.pathtype]);
      w.int32(GDS_RECORD.WIDTH, [p.width]);
      w.int32(GDS_RECORD.XY, p.points.flat());
      w.record(GDS_RECORD.ENDEL, DT_NONE);
    }
    for (const r of cell.refs ?? []) {
      w.record(GDS_RECORD.SREF, DT_NONE);
      w.ascii(GDS_RECORD.SNAME, r.cell);
      if (r.reflect || r.angle || (r.mag !== undefined && r.mag !== 1)) {
        w.bits(GDS_RECORD.STRANS, r.reflect ? 0x8000 : 0);
        if (r.mag !== undefined && r.mag !== 1) w.real8(GDS_RECORD.MAG, [r.mag]);
        if (r.angle) w.real8(GDS_RECORD.ANGLE, [r.angle]);
      }
      w.int32(GDS_RECORD.XY, [r.x, r.y]);
      w.record(GDS_RECORD.ENDEL, DT_NONE);
    }
    w.record(GDS_RECORD.ENDSTR, DT_NONE);
  }
  w.record(GDS_RECORD.ENDLIB, DT_NONE);
  return w.bytes();
}

// ---------- reader ----------

export class GdsError extends Error {}

/** The most copies one GDSII AREF or OASIS repetition is expanded into (a 2k × 2k memory array fits). */
export const MAX_ARRAY_COPIES = 4_194_304;

interface Rec {
  type: number;
  dataType: number;
  data: Uint8Array;
  offset: number;
}

function* records(bytes: Uint8Array): Generator<Rec> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0;
  while (at + 4 <= bytes.length) {
    const len = dv.getUint16(at);
    if (len === 0) {
      // Zero padding after ENDLIB (tape-block padding) is allowed.
      at += 2;
      continue;
    }
    if (len < 4 || at + len > bytes.length) throw new GdsError(`Corrupt GDSII record at byte ${at} (length ${len})`);
    yield { type: bytes[at + 2], dataType: bytes[at + 3], data: bytes.subarray(at + 4, at + len), offset: at };
    at += len;
  }
}

const i16 = (r: Rec) => {
  const dv = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  return Array.from({ length: r.data.length / 2 }, (_, i) => dv.getInt16(i * 2));
};
const i32 = (r: Rec) => {
  const dv = new DataView(r.data.buffer, r.data.byteOffset, r.data.byteLength);
  return Array.from({ length: r.data.length / 4 }, (_, i) => dv.getInt32(i * 4));
};
const r8 = (r: Rec) => Array.from({ length: r.data.length / 8 }, (_, i) => fromGdsReal(r.data, i * 8));
const str = (r: Rec) => {
  let s = "";
  for (const b of r.data) if (b !== 0) s += String.fromCharCode(b);
  return s;
};
const pairs = (v: number[]): [number, number][] => Array.from({ length: v.length / 2 }, (_, i) => [v[i * 2], v[i * 2 + 1]] as [number, number]);

/** Is this closed ring an axis-aligned rectangle? Returns it as a box. */
function asBox(points: [number, number][], layer: number, datatype: number): GdsBox | null {
  const ring = closed(points);
  if (ring.length !== 5) return null;
  const xs = new Set(ring.map((p) => p[0]));
  const ys = new Set(ring.map((p) => p[1]));
  if (xs.size !== 2 || ys.size !== 2) return null;
  for (let i = 0; i < 4; i++) {
    const [ax, ay] = ring[i];
    const [bx, by] = ring[i + 1];
    if (ax !== bx && ay !== by) return null;
  }
  const [x1, x2] = [...xs].sort((a, b) => a - b);
  const [y1, y2] = [...ys].sort((a, b) => a - b);
  return { layer, datatype, x1, y1, x2, y2 };
}

/**
 * Reads a GDSII stream. Rectangular boundaries come back as boxes, everything else as
 * polygons (without the repeated closing point). AREFs are expanded into SREFs.
 */
export function readGds(bytes: Uint8Array): GdsLibrary {
  const lib: GdsLibrary = { name: "", userUnit: 0.001, dbUnit: 1e-9, cells: [] };
  let cell: GdsCell | null = null;
  type El = { kind: "boundary" | "path" | "text" | "sref" | "aref" | "box" | "node"; layer: number; datatype: number; width: number; pathtype?: number; xy: number[]; text: string; sname: string; strans: number; mag?: number; angle?: number; colrow?: [number, number] };
  let el: El | null = null;
  let sawHeader = false;
  let ended = false;
  for (const r of records(bytes)) {
    if (ended) break;
    switch (r.type) {
      case GDS_RECORD.HEADER:
        sawHeader = true;
        break;
      case GDS_RECORD.BGNLIB: {
        const w = i16(r);
        if (w.length >= 6) lib.modified = new Date(w[0] < 1900 ? w[0] + 1900 : w[0], w[1] - 1, w[2], w[3], w[4], w[5]);
        break;
      }
      case GDS_RECORD.LIBNAME:
        lib.name = str(r);
        break;
      case GDS_RECORD.UNITS: {
        const [u, d] = r8(r);
        lib.userUnit = u;
        lib.dbUnit = d;
        break;
      }
      case GDS_RECORD.BGNSTR:
        cell = { name: "", boxes: [], polygons: [], paths: [], texts: [], refs: [] };
        break;
      case GDS_RECORD.STRNAME:
        if (cell) cell.name = str(r);
        break;
      case GDS_RECORD.ENDSTR:
        if (cell) lib.cells.push(cell);
        cell = null;
        break;
      case GDS_RECORD.BOUNDARY:
      case GDS_RECORD.PATH:
      case GDS_RECORD.TEXT:
      case GDS_RECORD.SREF:
      case GDS_RECORD.AREF:
      case GDS_RECORD.BOX:
      case GDS_RECORD.NODE: {
        const kind = ({ [GDS_RECORD.BOUNDARY]: "boundary", [GDS_RECORD.PATH]: "path", [GDS_RECORD.TEXT]: "text", [GDS_RECORD.SREF]: "sref", [GDS_RECORD.AREF]: "aref", [GDS_RECORD.BOX]: "box", [GDS_RECORD.NODE]: "node" } as Record<number, El["kind"]>)[r.type];
        el = { kind, layer: 0, datatype: 0, width: 0, xy: [], text: "", sname: "", strans: 0 };
        break;
      }
      case GDS_RECORD.LAYER:
        if (el) el.layer = i16(r)[0];
        break;
      case GDS_RECORD.DATATYPE:
      case GDS_RECORD.TEXTTYPE:
      case GDS_RECORD.BOXTYPE:
        if (el) el.datatype = i16(r)[0];
        break;
      case GDS_RECORD.WIDTH:
        if (el) el.width = i32(r)[0];
        break;
      case GDS_RECORD.PATHTYPE:
        if (el) el.pathtype = i16(r)[0];
        break;
      case GDS_RECORD.XY:
        if (el) el.xy = i32(r);
        break;
      case GDS_RECORD.STRING:
        if (el) el.text = str(r);
        break;
      case GDS_RECORD.SNAME:
        if (el) el.sname = str(r);
        break;
      case GDS_RECORD.STRANS:
        if (el) el.strans = (r.data[0] << 8) | r.data[1];
        break;
      case GDS_RECORD.MAG:
        if (el) el.mag = r8(r)[0];
        break;
      case GDS_RECORD.ANGLE:
        if (el) el.angle = r8(r)[0];
        break;
      case GDS_RECORD.COLROW: {
        const v = i16(r);
        if (el) el.colrow = [v[0], v[1]];
        break;
      }
      case GDS_RECORD.ENDEL: {
        if (!el || !cell) throw new GdsError(`ENDEL outside an element at byte ${r.offset}`);
        const pts = pairs(el.xy);
        if (el.kind === "boundary" || el.kind === "box") {
          const b = asBox(pts, el.layer, el.datatype);
          if (b) cell.boxes!.push(b);
          else {
            const ring = pts.length > 1 && pts[0][0] === pts[pts.length - 1][0] && pts[0][1] === pts[pts.length - 1][1] ? pts.slice(0, -1) : pts;
            cell.polygons!.push({ layer: el.layer, datatype: el.datatype, points: ring });
          }
        } else if (el.kind === "path") {
          cell.paths!.push({ layer: el.layer, datatype: el.datatype, width: el.width, ...(el.pathtype !== undefined ? { pathtype: el.pathtype as 0 | 1 | 2 } : {}), points: pts });
        } else if (el.kind === "text") {
          cell.texts!.push({ layer: el.layer, texttype: el.datatype, x: pts[0]?.[0] ?? 0, y: pts[0]?.[1] ?? 0, text: el.text, ...(el.mag !== undefined ? { mag: el.mag } : {}) });
        } else if (el.kind === "sref") {
          cell.refs!.push({ cell: el.sname, x: pts[0]?.[0] ?? 0, y: pts[0]?.[1] ?? 0, ...(el.angle ? { angle: el.angle } : {}), ...(el.mag !== undefined ? { mag: el.mag } : {}), ...(el.strans & 0x8000 ? { reflect: true } : {}) });
        } else if (el.kind === "aref" && el.colrow && pts.length >= 3) {
          const [cols, rows] = el.colrow;
          // Each copy becomes a placement: a 150-byte file must not ask for a billion of them.
          if (!(cols * rows <= MAX_ARRAY_COPIES)) throw new GdsError(`An array of ${el.sname} has ${cols} × ${rows} copies, more than the ${MAX_ARRAY_COPIES.toLocaleString("en-US")} this reader places in one array. Check the file, or flatten that array in KLayout and read it again.`);
          const [o, c, rr] = pts;
          const dx = [(c[0] - o[0]) / cols, (c[1] - o[1]) / cols];
          const dy = [(rr[0] - o[0]) / rows, (rr[1] - o[1]) / rows];
          for (let i = 0; i < cols; i++)
            for (let j = 0; j < rows; j++)
              cell.refs!.push({ cell: el.sname, x: Math.round(o[0] + i * dx[0] + j * dy[0]), y: Math.round(o[1] + i * dx[1] + j * dy[1]), ...(el.angle ? { angle: el.angle } : {}), ...(el.strans & 0x8000 ? { reflect: true } : {}) });
        }
        el = null;
        break;
      }
      case GDS_RECORD.ENDLIB:
        ended = true;
        break;
      default:
        break; // properties, etc.: ignored
    }
  }
  if (!sawHeader) throw new GdsError("Not a GDSII stream: no HEADER record");
  if (!ended) throw new GdsError("Truncated GDSII stream: no ENDLIB record");
  return lib;
}

/**
 * The structure `top` of a GDS file and every structure it places (directly or further down),
 * children first, each with its parsed view and its original bytes (`raw`), and the file's
 * database unit. Given several files (a library whose cells place those of another), a structure
 * is taken from the first file that holds it; the files must share one database unit. Throws when
 * no file has such a structure or one places a structure none of them holds.
 */
export function gdsStructureTree(bytes: Uint8Array | Uint8Array[], top: string): { cells: GdsCell[]; dbUnit: number; userUnit: number } {
  const ixs = (Array.isArray(bytes) ? bytes : [bytes]).map(structureIndex);
  if (!ixs.length) throw new GdsError("No GDS file given");
  const ix = ixs[0];
  for (const o of ixs) if (Math.abs(o.dbUnit - ix.dbUnit) > ix.dbUnit * 1e-9) throw new GdsError(`The GDS files have different database units (${ix.dbUnit} m and ${o.dbUnit} m)`);
  const find = (n: string) => {
    for (const o of ixs) {
      const c = o.cell(n);
      if (c) return c;
    }
    return undefined;
  };
  const several = ixs.length > 1;
  const out: GdsCell[] = [];
  const done = new Set<string>();
  const visit = (n: string, trail: string[]) => {
    if (done.has(n)) return;
    if (trail.includes(n)) throw new GdsError(`GDS structure ${n} places itself`);
    const c = find(n);
    if (!c) throw new GdsError(trail.length ? `GDS structure ${trail[trail.length - 1]} places ${n}, which ${several ? "none of the files holds" : "the file does not hold"}` : several ? `None of the GDS files has a structure ${n}` : `The GDS file has no structure ${n}`);
    for (const r of c.refs ?? []) visit(r.cell, [...trail, n]);
    done.add(n);
    out.push(c);
  };
  visit(top, []);
  return { cells: out, dbUnit: ix.dbUnit, userUnit: ix.userUnit };
}

interface StructureIndex {
  dbUnit: number;
  userUnit: number;
  /** One structure, parsed on first use, with its original bytes. */
  cell(name: string): GdsCell | undefined;
}

const indexes = new WeakMap<Uint8Array, StructureIndex>();

/**
 * Where each structure of a GDS file lies, so that a few structures of a large library (a
 * foundry's I/O library is tens of MB) are parsed without parsing the rest. Kept per file.
 */
function structureIndex(bytes: Uint8Array): StructureIndex {
  const hit = indexes.get(bytes);
  if (hit) return hit;
  const raw = new Map<string, Uint8Array>();
  let start = -1, headerEnd = -1;
  let name = "";
  for (const r of records(bytes)) {
    if (r.type === GDS_RECORD.BGNSTR) {
      start = r.offset;
      if (headerEnd < 0) headerEnd = r.offset;
    } else if (r.type === GDS_RECORD.STRNAME && start >= 0) name = str(r);
    else if (r.type === GDS_RECORD.ENDSTR && start >= 0) {
      raw.set(name, bytes.subarray(start, r.offset + 4));
      start = -1;
    } else if (r.type === GDS_RECORD.ENDLIB) {
      if (headerEnd < 0) headerEnd = r.offset;
      break;
    }
  }
  if (headerEnd < 0) throw new GdsError("The GDS file ends before its library is complete");
  const header = bytes.subarray(0, headerEnd);
  const endlib = new Uint8Array([0, 4, 0x04, 0x00]);
  const one = (body: Uint8Array) => {
    const b = new Uint8Array(header.length + body.length + 4);
    b.set(header, 0);
    b.set(body, header.length);
    b.set(endlib, header.length + body.length);
    return readGds(b);
  };
  const units = one(new Uint8Array(0));
  const parsed = new Map<string, GdsCell>();
  const ix: StructureIndex = {
    dbUnit: units.dbUnit,
    userUnit: units.userUnit,
    cell(n) {
      const done = parsed.get(n);
      if (done) return done;
      const body = raw.get(n);
      if (!body) return undefined;
      const c = one(body).cells[0];
      const cell = { ...c, raw: body.slice() };
      parsed.set(n, cell);
      return cell;
    },
  };
  indexes.set(bytes, ix);
  return ix;
}

/**
 * A small GDS file holding only the named structures of a large one (each with everything it
 * places), copied byte for byte. Setup uses it to keep just the foundry cells a package needs.
 * The library and structure dates are fixed, so the same input always gives the same bytes and
 * a package can pin the result's SHA-256 (`subset[].sha256`). Cutting a subset again from its
 * own output gives the same bytes. Several files are searched in order for each structure
 * (`gdsStructureTree`).
 */
export function gdsSubset(bytes: Uint8Array | Uint8Array[], structures: string[], libName = "foundry_cells"): Uint8Array {
  const cells = new Map<string, GdsCell>();
  let units = { dbUnit: 1e-9, userUnit: 0.001 };
  for (const name of structures) {
    const tree = gdsStructureTree(bytes, name);
    units = { dbUnit: tree.dbUnit, userUnit: tree.userUnit };
    for (const c of tree.cells) if (!cells.has(c.name)) cells.set(c.name, c);
  }
  return writeGds({ name: libName, ...units, modified: new Date(2000, 0, 1), cells: [...cells.values()] });
}

/** Quick validity check: parses the stream and reports what it found. */
export function validateGds(bytes: Uint8Array): { ok: boolean; error?: string; cells: number; shapes: number; texts: number } {
  try {
    const lib = readGds(bytes);
    const shapes = lib.cells.reduce((n, c) => n + (c.boxes?.length ?? 0) + (c.polygons?.length ?? 0) + (c.paths?.length ?? 0), 0);
    const texts = lib.cells.reduce((n, c) => n + (c.texts?.length ?? 0), 0);
    const names = new Set(lib.cells.map((c) => c.name));
    for (const c of lib.cells) for (const r of c.refs ?? []) if (!names.has(r.cell)) return { ok: false, error: `Cell ${c.name} references missing cell ${r.cell}`, cells: lib.cells.length, shapes, texts };
    return { ok: lib.cells.length > 0, ...(lib.cells.length ? {} : { error: "No cells" }), cells: lib.cells.length, shapes, texts };
  } catch (e) {
    return { ok: false, error: (e as Error).message, cells: 0, shapes: 0, texts: 0 };
  }
}
