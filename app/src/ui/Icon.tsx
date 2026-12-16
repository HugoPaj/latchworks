// Line icons, drawn here so they look the same on every operating system.
// SMALL icons sit on a 16 px grid (chrome); TOOL icons on a 24 px grid (ribbon, browser).

const SMALL = {
  back: "M10 3 5 8l5 5M5 8h8",
  undo: "M6 3 3 6l3 3M3 6h6.5a3.5 3.5 0 0 1 0 7H6",
  redo: "m10 3 3 3-3 3M13 6H6.5a3.5 3.5 0 0 0 0 7H10",
  play: "M5 3v10l8-5z",
  stop: "M4 4h8v8H4z",
  down: "m4 6 4 4 4-4",
  up: "m4 10 4-4 4 4",
  right: "m6 4 4 4-4 4",
  more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  plus: "M8 3v10M3 8h10",
  check: "m3.5 8.5 3 3 6-7",
  close: "m4 4 8 8M12 4l-8 8",
  search: "M7 12A5 5 0 1 0 7 2a5 5 0 0 0 0 10zm3.5-1.5L14 14",
  // Panel toggles: the window with its panel's divider; the "On" forms also fill the pane (PANE).
  panelLeft: "M2 3h12v10H2zM6 3v10",
  panelBottom: "M2 3h12v10H2zM2 9h12",
  panelRight: "M2 3h12v10H2zM10 3v10",
  panelLeftOn: "M2 3h12v10H2zM6 3v10",
  panelBottomOn: "M2 3h12v10H2zM2 9h12",
  panelRightOn: "M2 3h12v10H2zM10 3v10",
  sun: "M8 11a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1",
  moon: "M13.5 9.5A6 6 0 0 1 6.5 2.5a6 6 0 1 0 7 7z",
  help: "M6 6a2 2 0 1 1 3 1.7c-.7.4-1 .8-1 1.6M8 12h.01",
  home: "M2.5 7.5 8 3l5.5 4.5M4 6.5V13h8V6.5",
  people: "M6 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM1.5 13.5c0-2.5 2-4 4.5-4s4.5 1.5 4.5 4M10.5 2.8a2.5 2.5 0 0 1 0 4.4M12 9.8c1.5.5 2.5 1.8 2.5 3.7",
  save: "M3 3h8l2 2v8H3zM5.5 3v3.5h5V3M5.5 13V9.5h5V13",
  popout: "M10 2.75h3.25V6M13.25 2.75 8 8M11.75 9.25v4h-9v-9h4",
  dockIn: "M6.5 13H3V9.5M3 13l5.5-5.5M4.5 7V3.5h8v8H9",
  grip: "M6 3.5h.01M10 3.5h.01M6 8h.01M10 8h.01M6 12.5h.01M10 12.5h.01",
} as const;

const TOOL = {
  nmos: "M3 12h5M8 7v10M11 6v12M11 8h6V3M11 16h6v5",
  opPoint: "M4 4v16h16M7 17c2-9 5-11 11-11M12.5 9.2a1.6 1.6 0 1 0 .01 0M12.5 12.5V17M9 9.2H6",
  pmos: "M2 12h2.5M7.5 12a1.5 1.5 0 1 1-3 0 1.5 1.5 0 0 1 3 0zM8.5 7v10M11.5 6v12M11.5 8h6V3M11.5 16h6v5",
  wire: "M4 19v-7h16V5M4 19h.01M20 5h.01",
  gnd: "M12 3v8M5 11h14M8 15h8M11 19h2",
  vdd: "M12 21V8M6 8h12M12 8V4",
  pulse: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM7 14.5h3v-5h4v5h3",
  dc: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 6.5v4M10 8.5h4M10 15.5h4",
  sine: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM7 12c1.2-4.5 3-4.5 5 0s3.8 4.5 5 0",
  pwl: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM6.5 14.5 9.5 9l2.5 4 2.5-4.5 3 5",
  isource: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v9M9 13l3 3.5 3-3.5",
  res: "M12 2v4l4 1.5-8 3 8 3-8 3 4 1.5v4",
  cap: "M12 2v8M5 10h14M5 14h14M12 14v8",
  ind: "M12 2v3a2.5 2.5 0 0 1 0 5 2.5 2.5 0 0 1 0 5 2.5 2.5 0 0 1 0 5v2",
  diode: "M12 2v6M6 8h12l-6 8zM6 16h12M12 16v6",
  npn: "M3 12h6M9 6v12M9 9.5 16 5V2M9 14.5 16 19v3M16 19l-3.6-.4M16 19l-1.6-3.2",
  pnp: "M3 12h6M9 6v12M9 9.5 16 5V2M9 14.5 16 19v3M9 9.5l3.6.4M9 9.5l1.6-3.2",
  pinIn: "M3 7h9l4 5-4 5H3zM16 12h5",
  pinOut: "M8 7h9l4 5-4 5H8zM8 12H3",
  label: "M4 12l7-7h9v9l-7 7zM16 8.5h.01",
  block: "M6 5h12v14H6zM2 9h4M2 15h4M18 12h4",
  sheet: "M6 3h8l4 4v14H6zM14 3v4h4M12 11v6M9 14h6",
  select: "M5 3l14 8-6 2-2 6z",
  rotate: "M20 12a8 8 0 1 1-2.3-5.7M20 4v4h-4",
  mirror: "M12 3v18M9 7l-6 5 6 5zM15 7l6 5-6 5z",
  duplicate: "M9 9h11v11H9zM5 15H4V4h11v1",
  compare: "M3 5h7v14H3zM14 5h7v14h-7zM14 12h7M5.5 9.5h2M5.5 14.5h2",
  keepVersion: "M12 7v5l3 2M4.5 12a7.5 7.5 0 1 0 2.3-5.4M4 4v3.5h3.5",
  trash: "M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6",
  copy: "M8 8h12v12H8zM4 16V4h12",
  paste: "M8 5H6v15h12V5h-2M9 3h6v4H9z",
  selectAll: "M4 8V4h4M10 4h4M16 4h4v4M20 10v4M20 16v4h-4M14 20h-4M8 20H4v-4M4 14v-4",
  undoBig: "M9 5 4 10l5 5M4 10h10a5 5 0 0 1 0 10h-3",
  redoBig: "m15 5 5 5-5 5M20 10H10a5 5 0 0 0 0 10h3",
  run: "M7.5 5.6v12.8a1 1 0 0 0 1.5.86l10.4-6.4a1 1 0 0 0 0-1.72L9 4.74a1 1 0 0 0-1.5.86z",
  halt: "M7.5 6h9A1.5 1.5 0 0 1 18 7.5v9a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 6 16.5v-9A1.5 1.5 0 0 1 7.5 6z",
  live: "M13 2 4 14h7l-1 8 9-12h-7z",
  probe: "M12 2v5M12 17v5M2 12h5M17 12h5M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z",
  setup: "M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1M15 4v4M9 10v4M17 16v4",
  corner: "M4 17a8 8 0 1 1 16 0M12 17l4-6M4 20h16",
  simDc: "M4 4v16h16M7 17c5 0 5-10 11-10",
  simAc: "M4 4v16h16M7 8h6l5 8",
  simNoise: "M4 4v16h16M6 13l2-4 2 6 2-8 2 7 2-4 2 3",
  simStb: "M4 4v16h16M6 9c4 0 6 2 12 8M6 16h12",
  simSp: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM3 12h18M12 3a6 6 0 0 1 0 18M16.5 6a4.5 4.5 0 0 1 0 12",
  simSweep: "M4 4v16h16M7 16c4 0 6-3 11-9M7 17c5 0 7-1 11-5M7 15c3 0 5-5 9-10",
  simMc: "M4 20h16M6 20c3 0 3-14 6-14s3 14 6 14M12 6v14",
  simOptions: "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M5.6 18.4l2.1-2.1M16.3 7.7l2.1-2.1",
  controlled: "M12 4 20 12 12 20 4 12zM10 12h4M12 10v4",
  bsource: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9.5 8h3.5a2 2 0 0 1 0 4H9.5zm0 4h4a2 2 0 0 1 0 4H9.5z",
  vswitch: "M4 9h4M4 15h4M16 4v5M16 15v5M16 15 11 8",
  iprobe: "M2 12h4M18 12h4M6 7h12v10H6zM9 12h6m-2-2 2 2-2 2",
  port: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM9 16V8h3.5a2.5 2.5 0 0 1 0 5H9",
  opamp: "M5 5l14 7-14 7zM2 9h3M2 15h3M19 12h3",
  tline: "M2 8h4M2 16h4M18 8h4M18 16h4M6 6h12v12H6zM6 10h12M6 14h12",
  balun: "M2 8h4M2 16h4M18 8h4M18 16h4M6 7a2.5 2.5 0 0 1 0 5 2.5 2.5 0 0 1 0 5M18 7a2.5 2.5 0 0 0 0 5 2.5 2.5 0 0 0 0 5M11 6v12M13 6v12",
  sparam: "M2 9h4M2 15h4M18 9h4M18 15h4M6 5h12v14H6zM12 8.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7zM8.5 12h7",
  mutual: "M7 5a2.5 2.5 0 0 1 0 5 2.5 2.5 0 0 1 0 5 2.5 2.5 0 0 1 0 5M17 5a2.5 2.5 0 0 0 0 5 2.5 2.5 0 0 0 0 5 2.5 2.5 0 0 0 0 5M11 4v16M13 4v16",
  verilog: "M5 5h14v14H5zM2 9h3M2 15h3M19 12h3M9 9l3 6 3-6",
  netlist: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  checks: "M4 6l2 2 3-4M4 14l2 2 3-4M12 7h8M12 15h8",
  waves: "M3 15h4V8h5v7h4V8h5",
  fit: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5M9 9h6v6H9z",
  zoomIn: "M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15zM16 16l5 5M10.5 7.5v6M7.5 10.5h6",
  zoomOut: "M10.5 18a7.5 7.5 0 1 0 0-15 7.5 7.5 0 0 0 0 15zM16 16l5 5M7.5 10.5h6",
  grid: "M4 4h16v16H4zM9.3 4v16M14.7 4v16M4 9.3h16M4 14.7h16",
  split: "M4 5h16v14H4zM12 5v14",
  maximize: "M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5",
  generate: "M3 5h7v7H3zM14 12h7v7h-7zM10 8.5h4.5V12M6.5 12v4.5H14",
  move: "M12 3v18M3 12h18M9 6l3-3 3 3M9 18l3 3 3-3M6 9l-3 3 3 3M18 9l3 3-3 3",
  ruler: "M3 16 16 3l5 5L8 21zM7.5 11.5l2 2M10.5 8.5l2 2M13.5 5.5l2 2",
  layers: "M12 3l9 5-9 5-9-5zM3 12.5l9 5 9-5M3 16.5l9 5 9-5",
  ratsnest: "M5 6a1.5 1.5 0 1 0 .01 0M19 9a1.5 1.5 0 1 0 .01 0M9 19a1.5 1.5 0 1 0 .01 0M6.3 7l11.2 1.8M5.8 7.4l2.6 10.2M18 10.2l-7.8 7.6",
  drc: "M12 3l8 3v6c0 5-3.6 8-8 9-4.4-1-8-4-8-9V6zM8.5 12l2.5 2.5 4.5-5",
  pex: "M2 12h4l2-5 3 10 3-10 3 10 2-5h3",
  restore: "M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5",
  theme: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 3v18M12 7l5 5-5 5",
  export: "M12 15V4M8 8l4-4 4 4M5 14v6h14v-6",
  image: "M4 5h16v14H4zM4 16l5-5 4 4 3-3 4 4M15 9h.01",
  print: "M7 9V3h10v6M7 17H4v-8h16v8h-3M7 14h10v7H7z",
  zoomBox: "M4 4h9v9H4zM13 13l7 7M16.5 20H20v-3.5",
  table: "M4 5h16v14H4zM4 10h16M4 15h16M10 5v14",
  tutorial: "M2 9l10-5 10 5-10 5zM6 11.5V16c2 2 10 2 12 0v-4.5",
  keyboard: "M3 7h18v10H3zM7 11h.01M11 11h.01M15 11h.01M8 14h8",
  about: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 11v6M12 7.5h.01",
  eye: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  eyeOff: "M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12zM4 4l16 16",
  lock: "M6 11h12v9H6zM8 11V8a4 4 0 0 1 8 0v3",
  unlock: "M6 11h12v9H6zM8 11V8a4 4 0 0 1 7.6-1.7",
  folder: "M3 6h6l2 2h10v11H3z",
  chip: "M7 7h10v10H7zM10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4",
  schematic: "M3 12h5M8 7v10M11 6v12M11 8h5V3M11 16h5v5M16 12h5",
  folderOpen: "M3 19V6h6l2 2h8v3M3 19l3-8h16l-3 8z",
  share: "M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7zM2.5 20c0-3.5 3-6 6.5-6s6.5 2.5 6.5 6M16 4.2a3.5 3.5 0 0 1 0 6.6M18 14.3c2.1.8 3.5 2.8 3.5 5.7",
  // layout drawing and arranging
  rect: "M4 6h16v12H4z",
  polygon: "M4 4h9v6h7v10H4z",
  path: "M3 17h8V7h10",
  via: "M5 5h14v14H5zM9 9h6v6H9zM5 5l4 4M19 5l-4 4M5 19l4-4M19 19l-4-4",
  stretch: "M4 6h9v12H4zM13 12h8M18 9l3 3-3 3",
  alignLeft: "M4 3v18M8 6h10v4H8zM8 14h6v4H8z",
  alignRight: "M20 3v18M6 6h10v4H6zM10 14h6v4h-6z",
  alignTop: "M3 4h18M6 8h4v10H6zM14 8h4v6h-4z",
  alignBottom: "M3 20h18M6 6h4v10H6zM14 10h4v6h-4z",
  alignHCenter: "M12 3v18M6 6h12v4H6zM8 14h8v4H8z",
  alignVCenter: "M3 12h18M6 6h4v12H6zM14 8h4v8h-4z",
  distributeX: "M3 4v16M21 4v16M9 7h6v10H9z",
  distributeY: "M4 3h16M4 21h16M7 9h10v6H7z",
  array: "M4 4h4v4H4zM10 4h4v4h-4zM16 4h4v4h-4zM4 10h4v4H4zM10 10h4v4h-4zM16 10h4v4h-4z",
  fill: "M4 4h16v16H4zM6.5 6.5h3v3h-3zM14.5 6.5h3v3h-3zM10.5 10.5h3v3h-3zM6.5 14.5h3v3h-3zM14.5 14.5h3v3h-3z",
  unfill: "M4 4h16v16H4zM7 7l10 10",
  density: "M3 20h18M5 20v-7M9.5 20V6M14 20v-9M18.5 20V9M3 9h18",
  antenna: "M12 21V10M12 10L6 3M12 10l6-7M12 10V3M8 21h8",
  tap: "M3 8h18v8H3zM6.5 10.5h3v3h-3zM14.5 10.5h3v3h-3zM12 16v5M8 21h8",
  variables: "M8 4c-1.8 0-2.5 1-2.5 2.5v3c0 1.2-.7 2.5-2 2.5 1.3 0 2 1.3 2 2.5v3c0 1.5.7 2.5 2.5 2.5M16 4c1.8 0 2.5 1 2.5 2.5v3c0 1.2.7 2.5 2 2.5-1.3 0-2 1.3-2 2.5v3c0 1.5-.7 2.5-2.5 2.5M10 10l4 4M14 10l-4 4",
  chop: "M4 6h12v12H4zM13 13h7v7h-7zM11 4v4M20 11h-4",
  merge: "M4 5h10v9H4zM10 10h10v9H10z",
  signoff: "M12 3l8 3v6c0 5-3.6 8-8 9-4.4-1-8-4-8-9V6zM8 11.5l2 2 4-4M10.5 15l1.5 1.5 4-4",
  padring: "M3 3h18v18H3zM8 8h8v8H8zM6 3v2M12 3v2M18 3v2M6 19v2M12 19v2M18 19v2M3 6h2M3 12h2M3 18h2M19 6h2M19 12h2M19 18h2",
  harness: "M4 4h16v16H4zM8 4v3M12 4v3M16 4v3M8 17v3M12 17v3M16 17v3M9 9h6v6H9z",
  clear: "M5 6h10M5 11h7M5 16h5M15 13l5 5M20 13l-5 5",
  heatmap: "M4 18c2-5 4-11 6-11s3 7 5 7 3-4 5-8M4 20h16M7 14h.01M13 10h.01M17 14h.01",
  tools: "M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.3 2.3-2.5-.5-.5-2.5z",
  // Tune: three slider tracks, each with its knob.
  tune: "M4 6h5M13 6h7M4 12h10M18 12h2M4 18h2M10 18h10M11 4v4M16 10v4M8 16v4",
  // Layout intent: a matched group (A B B A fingers), a symmetric pair about an axis, a net's width rule.
  matchGroup: "M4 5h3v14H4zM10 5h1.5v14H10zM13.5 5H15v14h-1.5zM18 5h3v14h-3zM3 21h18",
  symmetry: "M12 3v2.5M12 8.5v2.5M12 13.5v2.5M12 19v2M3 8h6v8H3zM15 8h6v8h-6z",
  netRule: "M3 9h18M3 15h18M12 3v4M12 17v4M10.5 5.5 12 7l1.5-1.5M10.5 18.5 12 17l1.5 1.5",
} as const;

export type IconName = keyof typeof SMALL | keyof typeof TOOL;

const FILLED: IconName[] = ["play", "stop"];
/** Icon line weight in screen pixels, and the diameter of the dots of dot icons. */
const STROKE_PX = 1.1;
const DOT_PX = 1.5;
const DOTS: IconName[] = ["more", "grip"];
/** A filled sub-shape drawn over the outline: the pane of a panel toggle that is shown. */
const PANE: Partial<Record<IconName, string>> = {
  panelLeftOn: "M2 3h4v10H2z",
  panelBottomOn: "M2 9h12v4H2z",
  panelRightOn: "M10 3h4v10h-4z",
};

export function Icon({ name, size }: { name: IconName; size?: number }) {
  const small = name in SMALL;
  const d = small ? SMALL[name as keyof typeof SMALL] : TOOL[name as keyof typeof TOOL];
  const box = small ? 16 : 24;
  const px = size ?? box;
  // One line weight on screen at every size and grid: STROKE_PX, and dot icons a little heavier
  // so their dots read as the same weight as a line.
  const strokeWidth = ((DOTS.includes(name) ? DOT_PX : STROKE_PX) * box) / px;
  return (
    <svg className="ico" width={px} height={px} viewBox={`0 0 ${box} ${box}`} fill={FILLED.includes(name) ? "currentColor" : "none"} stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d={d} />
      {PANE[name] && <path d={PANE[name]} fill="currentColor" stroke="none" />}
    </svg>
  );
}
