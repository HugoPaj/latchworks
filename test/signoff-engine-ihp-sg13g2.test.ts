// test/signoff-engine.test.ts on ihp-sg13g2 alone, all but the pad ring (see test/engine-pdk.ts).
import { onPdk } from "./engine-pdk.ts";

await onPdk("ihp-sg13g2", () => import("./signoff-engine.test.ts"), { LATCHWORKS_SIGNOFF_PART: "other" });
