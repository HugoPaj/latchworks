// The MCP server's tools, in the order `tools/list` gives them: one list per tool family.

import type { ToolDef } from "./mcp-core.ts";
import { schematicTools } from "./mcp-tools-schematic.ts";
import { simTools } from "./mcp-tools-sim.ts";
import { layoutTools } from "./mcp-tools-layout.ts";
import { copilotTools } from "./mcp-tools-copilot.ts";
import { exportTools } from "./mcp-tools-export.ts";
import { projectTools } from "./mcp-tools-project.ts";
import { rfTools } from "./mcp-tools-rf.ts";

/** Every tool the server offers. */
export const TOOLS: ToolDef[] = [...schematicTools, ...simTools, ...layoutTools, ...copilotTools, ...rfTools, ...exportTools, ...projectTools];

/** Tool names, for documentation and tests. */
export const TOOL_NAMES = TOOLS.map((t) => t.name);
