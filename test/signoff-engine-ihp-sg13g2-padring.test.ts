// test/signoff-engine.test.ts's pad ring tests on ihp-sg13g2 alone (see test/engine-pdk.ts).
import { onPdk } from "./engine-pdk.ts";

await onPdk("ihp-sg13g2", () => import("./signoff-engine.test.ts"), { LATCHWORKS_SIGNOFF_PART: "padring" });
