// test/signoff-engine.test.ts on sky130 alone (see test/engine-pdk.ts).
import { onPdk } from "./engine-pdk.ts";

await onPdk("sky130", () => import("./signoff-engine.test.ts"));
