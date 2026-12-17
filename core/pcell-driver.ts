// The one Python program Latchworks runs to draw a device with a foundry's KLayout PCell
// (docs/pdk-package-format.md, PCells). Pure data: the Node host writes it to a file and runs it
// with the Python it found (core/pcell-node.ts); the desktop app would do the same.
//
// It reads one JSON request on stdin:
//   { "paths": [folders put first on sys.path], "import": "module", "init": "function or ''",
//     "library": "SG13_dev", "technology": "sg13g2" or "", "cell": "rsil",
//     "params": {name: value}, "structure": "name of the written cell", "out": "file.gds",
//     "env": {name: value}, "probe": true (only report the versions) }
// and writes one JSON reply on stdout:
//   { "ok": true, "python": "3.12.3", "klayout": "0.30.14", "structure", "bbox": [x1,y1,x2,y2] (nm),
//     "layers": [{"gds": [l, d], "bbox": [...]}], "pins": [{"name", "term", "gds": [l, d], "box": [...]}],
//     "texts": [{"text", "gds": [l, d], "at": [x, y]}] }
// or { "ok": false, "error": "...", "python", "klayout" }. Anything the library prints goes to stderr.
//
// KLayout's PCell libraries are written against the application's `pya`; the pip module has the
// same classes split over klayout.tl, klayout.db and klayout.rdb, so `pya` is made of those three.

export const PCELL_DRIVER_PY = String.raw`# Latchworks PCell driver (core/pcell-driver.ts). Reads a JSON request on stdin, writes a JSON reply.
import json, os, sys, types

def reply(obj, code=0):
    sys.stdout = sys.__stdout__
    sys.stdout.write(json.dumps(obj) + "\n")
    sys.stdout.flush()
    sys.exit(code)

class Tee:
    """The library's prints go to stderr (never into the reply), and the last lines are kept for the error."""
    def __init__(self):
        self.tail = []
    def write(self, text):
        sys.__stderr__.write(text)
        for line in str(text).splitlines():
            line = line.replace("\x1b[91m", "").replace("\x1b[00m", "").replace("\x1b[0m", "").strip()
            if line:
                self.tail = (self.tail + [line])[-40:]
        return len(text)
    def flush(self):
        sys.__stderr__.flush()
    def isatty(self):
        return False
    def __getattr__(self, name):
        return getattr(sys.__stderr__, name)

tee = Tee()
sys.stdout = tee
sys.stderr = tee

def last_error():
    errs = [l for l in tee.tail if "Error" in l or "error" in l]
    return errs[-1] if errs else ""
versions = {"python": "%d.%d.%d" % sys.version_info[:3], "klayout": ""}
try:
    req = json.loads(sys.stdin.read() or "{}")
except Exception as e:
    reply(dict(versions, ok=False, error="the request is not JSON: %s" % e), 2)
try:
    import klayout
    import klayout.db as db
    versions["klayout"] = getattr(klayout, "__version__", "") or db.__version__
except Exception as e:
    reply(dict(versions, ok=False, error="Python has no klayout module (%s)" % e), 3)
if req.get("probe"):
    reply(dict(versions, ok=True))

pya = types.ModuleType("pya")
for name in ("klayout.tl", "klayout.db", "klayout.rdb"):
    try:
        mod = __import__(name, fromlist=["*"])
    except Exception:
        continue
    for k in dir(mod):
        if not k.startswith("_"):
            setattr(pya, k, getattr(mod, k))
sys.modules["pya"] = pya
for k, v in (req.get("env") or {}).items():
    os.environ.setdefault(str(k), str(v))
sys.path[:0] = [p for p in req.get("paths", []) if isinstance(p, str)]
sys.dont_write_bytecode = True
try:
    module = __import__(req["import"], fromlist=["*"])
    if req.get("init"):
        getattr(module, req["init"])()
except Exception as e:
    reply(dict(versions, ok=False, error="the PCell library %s did not load: %s: %s" % (req.get("import"), type(e).__name__, e)), 4)

lib = db.Library.library_by_name(req["library"], req["technology"]) if req.get("technology") else db.Library.library_by_name(req["library"])
if lib is None:
    reply(dict(versions, ok=False, error="the PCell library %s is not registered (libraries: %s)" % (req["library"], ", ".join(db.Library.library_names()))), 5)
names = [lib.layout().pcell_declaration(i).name() for i in lib.layout().pcell_ids()]
if req["cell"] not in names:
    reply(dict(versions, ok=False, error="%s has no PCell %s (it has %s)" % (req["library"], req["cell"], ", ".join(sorted(names)))), 6)
decl = lib.layout().pcell_declaration(req["cell"])
known = set(p.name for p in decl.get_parameters())
unknown = sorted(k for k in req.get("params", {}) if k not in known)
if unknown:
    reply(dict(versions, ok=False, error="the PCell %s takes no parameter %s (it takes %s)" % (req["cell"], ", ".join(unknown), ", ".join(sorted(known)))), 7)

ly = db.Layout()
ly.dbu = 0.001
if req.get("technology"):
    ly.technology_name = req["technology"]
try:
    pc = ly.create_cell(req["cell"], req["library"], req.get("params", {}))
except Exception as e:
    reply(dict(versions, ok=False, error="the PCell %s failed: %s: %s" % (req["cell"], type(e).__name__, e)), 8)
if pc is None:
    reply(dict(versions, ok=False, error="the PCell %s drew nothing" % req["cell"]), 8)
top = ly.create_cell(req["structure"])
top.insert(db.CellInstArray(pc.cell_index(), db.Trans()))
top.flatten(-1, True)
ly.cleanup()

def nm(b):
    return [b.left, b.bottom, b.right, b.top]

pins, texts, layers = [], [], []
for li in ly.layer_indexes():
    info = ly.get_info(li)
    gds = [info.layer, info.datatype]
    shapes = top.shapes(li)
    if shapes.is_empty():
        continue
    layers.append({"gds": gds, "bbox": nm(top.bbox_per_layer(li))})
    for s in shapes.each():
        if s.is_text():
            texts.append({"text": s.text.string, "gds": gds, "at": [s.text.x, s.text.y]})
            continue
        term = s.property("PIN_INFO__TERM_NAME")
        if term is not None:
            pins.append({"name": str(s.property("PIN_INFO__PIN_NAME") or term), "term": str(term), "gds": gds, "box": nm(s.bbox())})
    # Shape properties are the library's own bookkeeping: the GDS carries geometry only.
    for s in list(shapes.each()):
        if s.prop_id:
            s.prop_id = 0
if top.bbox().empty():
    why = last_error()
    reply(dict(versions, ok=False, error="the PCell %s drew nothing at these parameters%s" % (req["cell"], " (%s)" % why if why else "")), 8)
opts = db.SaveLayoutOptions()
opts.format = "GDS2"
opts.write_context_info = False
opts.gds2_write_timestamps = False
ly.clear_meta_info() if hasattr(ly, "clear_meta_info") else None
out = req["out"]
os.makedirs(os.path.dirname(os.path.abspath(out)), exist_ok=True)
ly.write(out, opts)
reply(dict(versions, ok=True, structure=req["structure"], bbox=nm(top.bbox()), layers=layers, pins=pins, texts=texts))
`;
