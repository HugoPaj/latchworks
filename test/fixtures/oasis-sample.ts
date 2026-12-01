// A stream-format library with every element kind the model has, shared by the OASIS tests.

import type { GdsLibrary } from "../../core/gds.ts";

/** Every element kind the library model has, with negative and large coordinates. */
export const sampleLibrary = (): GdsLibrary => ({
  name: "lib",
  userUnit: 0.001,
  dbUnit: 1e-9,
  cells: [
    {
      name: "leaf",
      boxes: [
        { layer: 68, datatype: 20, x1: -500, y1: -300, x2: 1200, y2: 400 },
        { layer: 1, datatype: 0, x1: 0, y1: 0, x2: 3_000_000, y2: 170 },
      ],
      polygons: [{ layer: 66, datatype: 20, points: [[0, 0], [1000, 0], [1000, 500], [500, 500], [500, 1000], [0, 1000]] }],
      paths: [
        { layer: 67, datatype: 20, width: 170, points: [[0, 0], [2000, 0], [2000, -1500]] },
        { layer: 67, datatype: 20, width: 140, pathtype: 2, points: [[-100, 50], [-100, 900]] },
        { layer: 67, datatype: 20, width: 200, points: [[0, 0], [700, 700]] },
      ],
      texts: [{ layer: 68, texttype: 5, x: -250, y: 125, text: "vdd!" }, { layer: 68, texttype: 5, x: 10, y: 10, text: "with space" }],
    },
    {
      name: "top",
      boxes: [{ layer: 235, datatype: 4, x1: -10_000, y1: -10_000, x2: 10_000, y2: 10_000 }],
      refs: [
        { cell: "leaf", x: 0, y: 0 },
        { cell: "leaf", x: 5000, y: -2500, angle: 90 },
        { cell: "leaf", x: -4000, y: 3000, angle: 270, reflect: true },
        { cell: "leaf", x: 7000, y: 7000, reflect: true },
        { cell: "leaf", x: -9000, y: -9000, angle: 45, mag: 2 },
      ],
    },
  ],
});
