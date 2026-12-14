// Sign-off: the PDK's own DRC and LVS decks, run by Magic, KLayout and Netgen.
// This module is pure. It turns a layout into a job (the files to write, the programs to
// run, the files to read back) and turns what came back into findings with a place and a
// fix, so they sit in the same list as the built-in checks. Running the job is the
// backend's part: `core/physical-tools.ts` in Node, `signoff.rs` in the desktop app.
// Which decks exist, and how each tool is started, comes from the PDK package
// (`layout.signoff`, docs/pdk-package-format.md); nothing here names a PDK.
//
// The code is split by concern: signoff-checks.ts (the checks, tools, job/run/report shapes and
// file names), signoff-job.ts (building a job) and signoff-read.ts (reading a run back); this
// module is the entry that re-exports them.

export {
  SIGNOFF_CHECKS,
  SIGNOFF_TOOLS,
  SIGNOFF_TOOL_INFO,
  signoffCellName,
  signoffChecks,
  signoffCoverageNote,
  signoffFindingLine,
  signoffRemarks,
  unprovenDeviceReasons,
  unprovenDevices,
  type SignoffCheck,
  type SignoffCheckInfo,
  type SignoffFile,
  type SignoffFinding,
  type SignoffFoundryCell,
  type SignoffRecordedDevice,
  type SignoffJob,
  type SignoffReport,
  type SignoffRun,
  type SignoffStep,
  type SignoffStepResult,
  type SignoffTool,
} from "./signoff-checks.ts";
export {
  abstractLef,
  boxedDeviceCircuit,
  buildSignoffJob,
  buildSignoffJobs,
  deviceLvsVariables,
  flatLvsStructures,
  hierarchicalLvsStructures,
  inlineSubcktInstances,
  klayoutLvsSchematicNetlist,
  klayoutElementNetlist,
  subcircuitDeviceNetlist,
  lvsBlackBoxDecls,
  lvsBlackBoxes,
  lvsBlackBoxLef,
  magicDrcAbstracts,
  magicDrcFlattened,
  signoffAbstractLef,
  lvsSchematicNetlist,
  macroLvsSchematic,
  pinAbstractLef,
  signoffFoundryCells,
  signoffGdsShare,
  type SignoffGdsShare,
  type SignoffInput,
} from "./signoff-job.ts";
export {
  cellLocalBox,
  cellTopBox,
  foundryRecord,
  klayoutLvsDeviceDifferences,
  klayoutLvsDifferencesInFoundryCells,
  lvsDeviceRecord,
  type KlayoutDeviceDifferences,
  parseKlayoutLvsReport,
  parseKlayoutReport,
  magicLoadProblem,
  parseMagicAntenna,
  parseNetgenReport,
  readSignoffRun,
} from "./signoff-read.ts";
export {
  MAGIC_PEX_CAP_OUT,
  MAGIC_PEX_OUT,
  SIGNOFF_PEX_VIEW,
  buildMagicPexJob,
  magicPexAvailable,
  magicPexScript,
  magicPexUnavailableReason,
  magicPexUnextracted,
  readMagicPexNetlist,
  readMagicPexRun,
  type SignoffPex,
} from "./signoff-pex.ts";
