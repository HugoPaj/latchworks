// A small hardened macro (GDS, LEF, powered CDL, Liberty, behavioural Verilog) that
// importHardenedMacro accepts: shared by test/digital-macro.test.ts, the dev backend's macro
// handlers (test/dev-backend-macros.test.ts) and the app's macro tests (app/test/macros-live.test.ts).

import { writeGds, type GdsLibrary } from "../core/gds.ts";

export const CELL = "ctr4";

export function macroGds(when: Date, dx = 0): Uint8Array {
  const lib: GdsLibrary = {
    name: "ctr4_lib",
    userUnit: 0.001,
    dbUnit: 1e-9,
    modified: when,
    cells: [
      { name: "std_inv", boxes: [{ layer: 68, datatype: 20, x1: 0, y1: 0, x2: 460, y2: 2720 }] },
      { name: CELL, boxes: [{ layer: 68, datatype: 20, x1: 100 + dx, y1: 100, x2: 900, y2: 300 }], refs: [{ cell: "std_inv", x: 0, y: 0 }, { cell: "std_inv", x: 460, y: 0 }] },
    ],
  };
  return writeGds(lib);
}

export const LEF = `VERSION 5.7 ;
MACRO ${CELL}
  CLASS BLOCK ;
  ORIGIN 0 0 ;
  SIZE 20.000 BY 10.000 ;
  PIN clk
    DIRECTION INPUT ;
    USE SIGNAL ;
    ANTENNAGATEAREA 0.126 ;
    PORT
      LAYER met2 ;
        RECT 0.000 1.000 0.500 1.500 ;
    END
  END clk
  PIN q[0]
    DIRECTION OUTPUT ;
    USE SIGNAL ;
    ANTENNADIFFAREA 0.4 ;
    PORT
      LAYER met2 ;
        RECT 19.500 1.000 20.000 1.500 ;
    END
  END q[0]
  PIN VPWR
    DIRECTION INOUT ;
    USE POWER ;
    PORT
      LAYER met1 ;
        RECT 0.000 9.500 20.000 10.000 ;
    END
  END VPWR
  PIN VGND
    DIRECTION INOUT ;
    USE GROUND ;
    PORT
      LAYER met1 ;
        RECT 0.000 0.000 20.000 0.500 ;
    END
  END VGND
  OBS
    LAYER met1 ;
      RECT 1.000 1.000 19.000 9.000 ;
  END
END ${CELL}
END LIBRARY
`;

export const CDL = `* powered netlist
.SUBCKT ${CELL} clk q[0] VPWR VGND
XU1 clk n1 VPWR VGND std_inv
XU2 n1 n2 VPWR VGND std_inv
XB1 n2 q[0]
+ VPWR VGND / sub_buf
.ENDS
.SUBCKT sub_buf a y VPWR VGND
XI0 a y VPWR VGND std_buf
.ENDS
`;

export const LIB = `library (ctr4_lib) {
  time_unit : "1ns";
  voltage_unit : "1V";
  current_unit : "1mA";
  capacitive_load_unit (1, pf);
  nom_voltage : 1.8;
  cell (${CELL}) {
    area : 200;
    pg_pin (VPWR) { pg_type : primary_power; voltage_name : VPWR; }
    pg_pin (VGND) { pg_type : primary_ground; voltage_name : VGND; }
    pin (clk) { direction : input; capacitance : 0.002; }
    pin (q[0]) { direction : output; }
  }
}
`;

export const VERILOG = `module ${CELL} (input clk, output reg [0:0] q);
  always @(posedge clk) q <= ~q;
endmodule
`;

export const base = { cellName: CELL, pdkId: "test-pdk", gds: macroGds(new Date(2024, 0, 2, 3, 4, 5)), lef: LEF, cdl: CDL, lib: LIB };

