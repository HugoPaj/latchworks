// The MCP protocol: resources and prompts, JSON-RPC dispatch of every method (initialize,
// tools/list, tools/call, ...), and the stdio transport (newline-delimited or Content-Length
// framed, with cancellation).

import { describeCircuit, formatDigestText } from "../core/agent-ops.ts";
import { withEvaluatedLiterals } from "../core/model/expr-literals.ts";
import { renderSchematicSvg } from "../core/agent-svg.ts";
import { buildNetlist } from "../core/netlist.ts";
import { toCircuit } from "../core/model/circuit.ts";
import type { Env } from "../core/model/symbols.ts";
import { STARTER_TEMPLATES } from "../core/model/templates.ts";
import { SERVER_NAME, SERVER_VERSION, PROTOCOLS, type Store, type McpServer, type ToolOutput, ToolError, pdkOf, cellArg } from "./mcp-core.ts";
import { ensureAppLink, agentNameOf } from "./mcp-session.ts";
import { TOOLS } from "./mcp-tools.ts";
import { takeSaveNotices } from "./cli.ts";
import { pluginSkills } from "../core/plugins-installed.ts";
import { readFileSync } from "node:fs";
import { badEnumArgs, badShapeArgs, canonicalEnums, misplacedArgHint, missingArgs, TOOL_SCHEMAS, unknownArgKeys, wrapLoneItems } from "./mcp-schemas.ts";

// ---------- resources and prompts ----------

function listResources(server: McpServer) {
  const p = server.store.read();
  return [
    { uri: "latchworks://project/digest", name: "Project digest", description: "Token-efficient digest of every cell (devices, nets, motifs, specs, checks).", mimeType: "text/markdown" },
    { uri: "latchworks://pdks", name: "Installed PDKs", description: "PDKs with supplies, corners and device counts.", mimeType: "application/json" },
    { uri: "latchworks://templates", name: "Starter templates", description: "Circuit templates for insert_template.", mimeType: "application/json" },
    ...p.cells.flatMap((c) => [
      { uri: `latchworks://cell/${encodeURIComponent(c.name)}/netlist`, name: `${c.name} netlist`, description: `SPICE netlist of ${c.name}.`, mimeType: "text/x-spice" },
      { uri: `latchworks://cell/${encodeURIComponent(c.name)}/schematic.svg`, name: `${c.name} schematic`, description: `SVG schematic of ${c.name}.`, mimeType: "image/svg+xml" },
    ]),
    // The agent skills of the plug-ins installed on this computer (core/plugins-installed.ts).
    ...pluginSkills().map((k) => ({ uri: skillUri(k.plugin, k.name), name: `${k.name} (skill)`, description: k.description || `An agent skill from the ${k.plugin} plug-in.`, mimeType: "text/markdown" })),
  ];
}

const skillUri = (plugin: string, name: string) => `latchworks://skills/${encodeURIComponent(plugin)}/${encodeURIComponent(name)}`;

async function readResource(server: McpServer, uri: string) {
  const p = server.store.read();
  const pdk = pdkOf(p.pdk.id);
  const env: Env = { pdk, project: p };
  if (uri === "latchworks://project/digest") {
    const text = p.cells.map((c) => formatDigestText(describeCircuit(p, c, env, { op: server.runtime.get(`live:${c.name}`)?.op?.devices ?? null }))).join("\n\n---\n\n") || "(empty project)";
    return { uri, mimeType: "text/markdown", text: `Project ${p.name} · PDK ${pdk.manifest.name} · corner ${p.corner}\n\n${text}` };
  }
  if (uri === "latchworks://pdks") return { uri, mimeType: "application/json", text: JSON.stringify((await TOOLS[0].run(server, {})).json, null, 1) };
  if (uri === "latchworks://templates") return { uri, mimeType: "application/json", text: JSON.stringify(STARTER_TEMPLATES.map((t) => ({ id: t.id, name: t.name, category: t.category, description: t.description, analyses: t.analyses })), null, 1) };
  const skill = pluginSkills().find((k) => skillUri(k.plugin, k.name) === uri);
  if (skill) return { uri, mimeType: "text/markdown", text: readFileSync(skill.file, "utf8") };
  const m = /^latchworks:\/\/cell\/([^/]+)\/(netlist|schematic\.svg)$/.exec(uri);
  if (m) {
    const cell = cellArg(p, decodeURIComponent(m[1]));
    if (m[2] === "netlist") return { uri, mimeType: "text/x-spice", text: buildNetlist(toCircuit(cell, env).circuit, pdk, { corner: p.corner }) };
    return { uri, mimeType: "image/svg+xml", text: renderSchematicSvg(cell, env, { op: server.runtime.get(`live:${cell.name}`)?.op?.devices ?? null }) };
  }
  throw new RpcError(-32002, `Resource not found: ${uri}`);
}

const PROMPTS = [
  {
    name: "design-from-spec",
    title: "Design from spec",
    description: "Design an analog block from a written specification with the Latchworks tools, closing the loop on simulation.",
    arguments: [
      { name: "spec", description: "The specification (e.g. 'OTA, 60 dB gain, 50 MHz UGF, PM > 60°, 2 pF load, 1.8 V').", required: true },
      { name: "cell", description: "Cell name to create.", required: false },
    ],
    build: (a: Record<string, string>) =>
      `Design ${a.cell ? `cell "${a.cell}"` : "a new cell"} for this specification:\n\n${a.spec}\n\nWorkflow:\n1. list_pdks / describe_circuit to learn the PDK and project.\n2. Pick a topology (insert_template if one fits: ${STARTER_TEMPLATES.map((t) => t.id).join(", ")}), otherwise build it with patch_schematic add_device ops (connections by net name).\n3. Encode every requirement with set_specs (limits = the spec) and enable the analyses with set_analyses.\n4. Size critical devices with size_with_gmid (gm/ID 8–12 for speed, 15–20 for gain/efficiency; L ≥ 2–4× Lmin for analog).\n5. run_sim with op=true: check every MOSFET is in saturation in the OP table; fix bias first.\n6. Fork an experiment, optimize_circuit against the specs, compare, promote the winner.\n7. run_specs_matrix over corners/temperatures; run_analog_lint; render_view_svg to inspect.\nReport the final sizing, the spec table with margins and anything still failing.`,
  },
  {
    name: "debug-failing-spec",
    title: "Debug failing spec",
    description: "Find why a spec fails and fix it with minimal changes.",
    arguments: [
      { name: "spec", description: "Name of the failing spec (default: whatever fails).", required: false },
      { name: "cell", description: "Cell name.", required: false },
    ],
    build: (a: Record<string, string>) =>
      `The spec ${a.spec ? `"${a.spec}"` : "results"} of ${a.cell ? `cell "${a.cell}"` : "the design"} fail. Debug systematically:\n1. describe_circuit and run_sim (op=true): read the failing value, the reason text, and the OP table — devices out of saturation, cutoff or near the edge (Vds < Vdsat + 100 mV) are prime suspects.\n2. run_analog_lint for SOA, matching and bulk problems.\n3. analyze_sensitivity_and_noise to find the 2–3 parameters that move the failing metric most.\n4. render_view_svg (plot) to look at the waveform or Bode plot.\n5. Fork an experiment, change only the top-ranked parameters (optimize_circuit with tight bounds), re-verify with run_specs_matrix, then compare and promote.\nExplain the root cause in one paragraph, the fix, and the before/after numbers.`,
  },
  {
    name: "tapeout-readiness-review",
    title: "Tapeout readiness review",
    description: "Checklist review before submitting a design to a shuttle.",
    arguments: [
      { name: "cell", description: "Top cell.", required: false },
      { name: "shuttle", description: "Shuttle id (tinytapeout, efabless, ihp-mpw, ...).", required: false },
    ],
    build: (a: Record<string, string>) =>
      `Review ${a.cell ? `cell "${a.cell}"` : "the top cell"} for tapeout${a.shuttle ? ` on ${a.shuttle}` : ""}. Produce a go/no-go table:\n1. describe_circuit: zero check errors, all ports named with directions.\n2. run_specs_matrix across all corners, -40/27/125 °C and min/nom/max supply: every spec passes, report yield and Cpk (≥ 1.33).\n3. run_analog_lint: no SOA errors, matched devices really matched, bulks tied.\n4. generate_and_verify_layout with simulate=true: DRC clean, LVS clean, post-layout spec deltas acceptable.\n5. build_tapeout_bundle${a.shuttle ? ` with shuttle ${a.shuttle}` : ""}: precheck passes, list the bundle files and SHA-256.\nFlag every blocker with the tool output that shows it and the fix.`,
  },
  {
    name: "layout-analog-block",
    title: "Lay out an analog block",
    description: "Constraint-driven layout of an analog block with the layout copilot tools: constraints, modgens and floorplan, intent routing, deterministic DRC autofix, then sign-off and parasitics.",
    arguments: [
      { name: "cell", description: "Cell to lay out.", required: false },
      { name: "goals", description: "What matters (e.g. 'matched input pair, shielded bias line, smallest area').", required: false },
    ],
    build: (a: Record<string, string>) =>
      `Lay out ${a.cell ? `cell "${a.cell}"` : "the cell"}${a.goals ? ` with these goals: ${a.goals}` : ""}. Every step is verified; never edit blind.\n1. Constraints: describe_circuit to find the motifs (diff pairs, mirrors, cascodes). set_layout_constraints: a matched-group (common-centroid-2d for a quad, interdigitated for mirrors) per matched set, a symmetry constraint for the differential half-circuits, net constraints (diff-pair with partnerNet, shielded with shieldNet, minWidthUm for supplies and high-current nets), device overrides (dummies, guard rings, isolated wells). get_layout_constraints must show no problems.\n2. Modgen and floorplan: generate_and_verify_layout with floorplan 2d-rows or symmetric and pinEdges for the pins; or layout_experiment fork two or three variants (row, 2d-rows, symmetric) and compare them on area, coupling, DRC, LVS and constraints, then promote the winner.\n3. Read the layout: inspect_layout_digest (connectivity.ratsnest, constraints, drc.clusters, next). Crop to any hot spot with violationIndex, net or device.\n4. Intent routing in one atomic patch_layout: route_diff_pair for diff-pair nets, mirror_route for symmetric nets, route_bus for buses, assist_route for the rest (without endpoints it routes a net's open ratsnest), shield_net for sensitive nets; abut and regenerate_device to tighten placement; update_from_schematic after schematic changes. A failing op or a regression rolls everything back: read the diagnostics and send the corrected patch.\n5. Deterministic DRC autofix: patch_layout op fix_drc; read applied and skipped (what still needs a reroute or a placement change) and fix those by hand.\n6. Sign-off and parasitics: generate_and_verify_layout is a regeneration, so use patch_layout save=true to keep the edited layout, then inspect_layout_digest pex=distributed (emIr after run_sim op=true) for the top nets by C, coupling and IR drop; run the foundry decks (generate_and_verify_layout signoff=true on a regenerated variant, or the CLI signoff) and feed deck findings back into fix_drc foundry.\nReport the floorplan chosen and why, constraint status, DRC/LVS, the worst parasitics and anything left for a human.`,
  },
];

// ---------- JSON-RPC ----------

class RpcError extends Error {
  code: number;
  constructor(code: number, message: string) {
    super(message);
    this.code = code;
  }
}

export interface JsonRpcMessage {
  jsonrpc: "2.0";
  id?: string | number | null;
  method?: string;
  params?: any;
  result?: unknown;
  error?: { code: number; message: string };
}

const REVIEW_NOTE = "Note: the person at the app reviews AI edits. This change is a proposal: it shows in their window only after they accept it, and if they reject it you will see it taken back. Tell them what you changed and why.";

/** True when someone in the session (the app window) has review mode on (app/src/collab/review.ts). */
export function reviewing(live: { awareness: import("y-protocols/awareness").Awareness; doc: import("yjs").Doc }): boolean {
  for (const [id, st] of live.awareness.getStates()) if (id !== live.doc.clientID && st && st.review === true) return true;
  return false;
}

function toolResult(out: ToolOutput) {
  const content: unknown[] = [];
  if (out.text !== undefined) content.push({ type: "text", text: out.text });
  if (out.json !== undefined) content.push({ type: "text", text: JSON.stringify(out.json, null, 1) });
  for (const img of out.images ?? []) content.push({ type: "image", data: img.data, mimeType: img.mimeType });
  return { content, ...(out.json !== undefined && typeof out.json === "object" && !Array.isArray(out.json) ? { structuredContent: out.json } : {}), isError: false };
}

/** Handles one JSON-RPC message (or batch); returns the response, or null for notifications. */
export async function handleJsonRpc(server: McpServer, msg: JsonRpcMessage | JsonRpcMessage[], signal?: AbortSignal): Promise<JsonRpcMessage | JsonRpcMessage[] | null> {
  if (Array.isArray(msg)) {
    const out = (await Promise.all(msg.map((m) => handleJsonRpc(server, m, signal)))).filter((x): x is JsonRpcMessage => !!x);
    return out.length ? out : null;
  }
  const id = msg?.id;
  const isNotification = id === undefined || id === null;
  if (!msg || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
    if (msg && (msg.result !== undefined || msg.error !== undefined)) return null; // a response to us
    return { jsonrpc: "2.0", id: id ?? null, error: { code: -32600, message: "Invalid request" } };
  }
  try {
    const result = await dispatch(server, msg.method, msg.params ?? {}, signal);
    return isNotification ? null : { jsonrpc: "2.0", id, result };
  } catch (e) {
    if (isNotification) return null;
    const code = e instanceof RpcError ? e.code : -32603;
    return { jsonrpc: "2.0", id, error: { code, message: (e as Error).message } };
  }
}

async function dispatch(server: McpServer, method: string, params: any, signal?: AbortSignal): Promise<unknown> {
  switch (method) {
    case "initialize": {
      server.initialized = true;
      // Without --name, people see the agent by the name of its client ("Claude", "Codex", ...).
      server.opts.name ??= agentNameOf(params.clientInfo);
      await ensureAppLink(server);
      const asked = typeof params.protocolVersion === "string" ? params.protocolVersion : PROTOCOLS[0];
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: false, subscribe: false }, prompts: { listChanged: false }, logging: {} },
        serverInfo: { name: SERVER_NAME, title: "Latchworks IC design", version: SERVER_VERSION },
        instructions:
          "Latchworks: analog/mixed-signal IC design on open PDKs (sky130, gf180mcu, ihp-sg13g2). Start with describe_circuit. Edit schematics semantically with patch_schematic (devices + pin→net maps, never coordinates). Set analyses and specs, run_sim (check the OP table), size with size_with_gmid, optimize_circuit, verify with run_specs_matrix and run_analog_lint, then generate_and_verify_layout and build_tapeout_bundle. Use experiment fork/compare/promote for risky changes.",
      };
    }
    case "notifications/initialized":
    case "notifications/cancelled":
    case "notifications/roots/list_changed":
      return {};
    case "ping":
      return {};
    case "logging/setLevel":
      return {};
    case "tools/list":
      return { tools: server.tools.map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema })) };
    case "tools/call": {
      await ensureAppLink(server);
      const tool = server.tools.find((t) => t.name === params.name);
      if (!tool) throw new RpcError(-32602, `Unknown tool "${params.name}". Tools: ${server.tools.map((t) => t.name).join(", ")}.`);
      let wrote = false;
      const rawStore = server.store;
      const trackingStore: Store = {
        get kind() {
          return rawStore.kind;
        },
        read: () => rawStore.read(),
        write: (next) => {
          wrote = true;
          // The number beside each design-variable expression follows it (core/model/expr-literals.ts).
          rawStore.write(withEvaluatedLiterals(next));
        },
      };
      server.store = trackingStore;
      try {
        if (signal?.aborted) throw new ToolError("Request cancelled.");
        const schema = TOOL_SCHEMAS[tool.name]?.inputSchema;
        const args = wrapLoneItems(schema, params.arguments ?? {}) as Record<string, any>;
        const unknown = unknownArgKeys(schema, args);
        if (unknown.length) {
          const props = (schema?.properties ?? {}) as Record<string, unknown>;
          const hint = misplacedArgHint(tool.name, Object.keys(args).filter((k) => !Object.hasOwn(props, k)));
          throw new ToolError(`${tool.name} does not take ${unknown.length === 1 && !unknown[0].split(" (")[0].includes(", ") ? "the argument" : "the arguments"} ${unknown.join(", ")}.${hint ? ` ${hint}` : ""} Nothing was changed: call it again with the arguments its input schema lists (tools/list).`);
        }
        const missing = missingArgs(schema, args);
        if (missing.length) throw new ToolError(`${tool.name} needs ${missing.join(", ")}. Nothing was changed: call it again with ${missing.length === 1 ? "it" : "them"}.`);
        const shape = badShapeArgs(schema, args);
        if (shape.length) throw new ToolError(`${tool.name}: ${shape.join("; ")}. Nothing was changed: call it again with each argument in the shape its input schema gives (tools/list).`);
        const bad = badEnumArgs(schema, args);
        if (bad.length) throw new ToolError(`${tool.name}: ${bad.join("; ")}. Nothing was changed: call it again with one of the values listed.`);
        const out = await tool.run(server, canonicalEnums(schema, args) as Record<string, any>, signal);
        const result = toolResult(out);
        for (const text of server.notices?.splice(0) ?? []) result.content.push({ type: "text", text });
        // A project folder read in an older format: its first save kept the old files (said once).
        for (const text of takeSaveNotices()) result.content.push({ type: "text", text });
        // People review agents' edits: say that this change waits for them, and what they decided.
        const live = server.live;
        if (live?.review) {
          for (const text of live.reviewNotices?.() ?? []) result.content.push({ type: "text", text });
          const note = wrote ? live.reviewNote?.() : null;
          if (note) result.content.push({ type: "text", text: note });
        } else if (wrote && live && reviewing(live)) result.content.push({ type: "text", text: REVIEW_NOTE });
        return result;
      } catch (e) {
        server.opts.log?.(`tool ${tool.name} failed: ${(e as Error).stack ?? e}`);
        return { content: [{ type: "text", text: `Error: ${(e as Error).message}` }], isError: true };
      } finally {
        if (server.store === trackingStore) server.store = rawStore;
      }
    }
    case "resources/list":
      return { resources: listResources(server) };
    case "resources/templates/list":
      return { resourceTemplates: [{ uriTemplate: "latchworks://cell/{name}/netlist", name: "Cell netlist", mimeType: "text/x-spice" }, { uriTemplate: "latchworks://cell/{name}/schematic.svg", name: "Cell schematic", mimeType: "image/svg+xml" }] };
    case "resources/read":
      await ensureAppLink(server);
      if (typeof params.uri !== "string") throw new RpcError(-32602, "resources/read needs a uri.");
      return { contents: [await readResource(server, params.uri)] };
    case "prompts/list":
      return { prompts: PROMPTS.map(({ build: _b, ...p }) => p) };
    case "prompts/get": {
      const p = PROMPTS.find((x) => x.name === params.name);
      if (!p) throw new RpcError(-32602, `Unknown prompt "${params.name}". Prompts: ${PROMPTS.map((x) => x.name).join(", ")}.`);
      const args = (params.arguments ?? {}) as Record<string, string>;
      for (const r of p.arguments) if (r.required && !args[r.name]) throw new RpcError(-32602, `Prompt "${p.name}" needs argument "${r.name}".`);
      return { description: p.description, messages: [{ role: "user", content: { type: "text", text: p.build(args) } }] };
    }
    default:
      throw new RpcError(-32601, `Method not found: ${method}`);
  }
}

// ---------- stdio transport ----------

/** Serves JSON-RPC over stdin/stdout until stdin closes. */
export async function serveStdio(server: McpServer, input: NodeJS.ReadableStream = process.stdin, output: NodeJS.WritableStream = process.stdout): Promise<void> {
  let buf = Buffer.alloc(0);
  let queue = Promise.resolve();
  const outOfBand = new Set<Promise<void>>();
  const inFlight = new Map<string | number, AbortController>();
  const cancelledIds = new Set<string | number>();
  const reply = (res: unknown, framed: boolean) => {
    if (!res) return;
    const body = JSON.stringify(res);
    output.write(framed ? `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}` : `${body}\n`);
  };
  const cancelById = (reqId: unknown, reason?: string) => {
    if (typeof reqId !== "string" && typeof reqId !== "number") return;
    inFlight.get(reqId)?.abort(reason ?? "cancelled");
    if (cancelledIds.size > 1024) cancelledIds.clear();
    cancelledIds.add(reqId);
  };
  const handle = (text: string, framed: boolean) => {
    let msg: JsonRpcMessage | JsonRpcMessage[];
    try {
      msg = JSON.parse(text);
    } catch {
      queue = queue.then(() => reply({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } }, framed));
      return;
    }
    if (!Array.isArray(msg) && msg?.jsonrpc === "2.0" && msg.method === "notifications/cancelled") {
      cancelById(msg.params?.requestId, typeof msg.params?.reason === "string" ? msg.params.reason : undefined);
      return;
    }
    if (!Array.isArray(msg) && msg?.jsonrpc === "2.0" && msg.method === "ping") {
      const p = handleJsonRpc(server, msg)
        .then((res) => reply(res, framed))
        .catch((e) => server.opts.log?.(String(e)))
        .finally(() => outOfBand.delete(p));
      outOfBand.add(p);
      return;
    }
    // Requests are answered in order; each waits for the previous one.
    const reqId = !Array.isArray(msg) && (typeof msg?.id === "string" || typeof msg?.id === "number") ? msg.id : undefined;
    const ac = new AbortController();
    if (reqId !== undefined) inFlight.set(reqId, ac);
    queue = queue
      .then(async () => {
        if (reqId !== undefined && cancelledIds.delete(reqId)) ac.abort("cancelled");
        reply(await handleJsonRpc(server, msg, ac.signal), framed);
      })
      .catch((e) => server.opts.log?.(String(e)))
      .finally(() => {
        if (reqId !== undefined) {
          inFlight.delete(reqId);
          cancelledIds.delete(reqId);
        }
      });
  };
  const pump = () => {
    for (;;) {
      // Skip blank lines between messages.
      while (buf.length && (buf[0] === 0x0a || buf[0] === 0x0d || buf[0] === 0x20)) buf = buf.subarray(1);
      if (!buf.length) return;
      if (buf[0] !== 0x7b && buf[0] !== 0x5b) {
        const end = buf.indexOf("\r\n\r\n");
        const endLf = buf.indexOf("\n\n");
        const sep = end >= 0 && (endLf < 0 || end <= endLf) ? { at: end, len: 4 } : endLf >= 0 ? { at: endLf, len: 2 } : null;
        if (sep) {
          const headers = buf.subarray(0, sep.at).toString("latin1");
          const match = /^content-length:\s*(\d+)/im.exec(headers);
          if (match) {
            const len = Number(match[1]);
            if (!Number.isFinite(len)) {
              buf = buf.subarray(sep.at + sep.len);
              continue;
            }
            if (buf.length < sep.at + sep.len + len) return;
            const body = buf.subarray(sep.at + sep.len, sep.at + sep.len + len).toString("utf8");
            buf = buf.subarray(sep.at + sep.len + len);
            handle(body, true);
            continue;
          }
        } else {
          const firstNl = buf.indexOf(0x0a);
          const firstLine = (firstNl >= 0 ? buf.subarray(0, firstNl) : buf).toString("latin1");
          if (/^[A-Za-z-]+(?:\s*:|$)/.test(firstLine.trimEnd())) return;
        }
      }
      const nl = buf.indexOf(0x0a);
      if (nl < 0) return;
      const line = buf.subarray(0, nl).toString("utf8").trim();
      buf = buf.subarray(nl + 1);
      if (line) handle(line, false);
    }
  };
  await new Promise<void>((resolveDone) => {
    input.on("data", (chunk: Buffer | string) => {
      buf = Buffer.concat([buf, typeof chunk === "string" ? Buffer.from(chunk) : chunk]);
      pump();
    });
    input.on("end", () => resolveDone());
    input.on("close", () => resolveDone());
  });
  await queue;
  if (outOfBand.size) await Promise.all([...outOfBand]);
}
