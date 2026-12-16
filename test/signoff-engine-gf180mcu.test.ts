// test/signoff-engine.test.ts on gf180mcu alone (see test/engine-pdk.ts).
import { onPdk } from "./engine-pdk.ts";

await onPdk("gf180mcu", () => import("./signoff-engine.test.ts"));
