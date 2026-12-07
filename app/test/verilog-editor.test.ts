// The Verilog editor's pure logic (model/verilog-highlight.ts): tokens, block comments across
// lines, the line an error points at, and Tab / Shift+Tab / Enter indentation.
//   node --test test/verilog-editor.test.ts   (in app/)

import assert from "node:assert/strict";
import { test } from "node:test";
import { extractVerilogErrorLine, indentVerilogSelection, newlineWithIndent, tokenizeVerilog, tokenizeVerilogLine, type VerilogToken } from "../src/model/verilog-highlight.ts";

const kinds = (tokens: VerilogToken[]) => tokens.filter((t) => t.kind !== "space").map((t) => [t.kind, t.text]);

test("keywords, identifiers, numbers, operators and punctuation", () => {
  const [line] = tokenizeVerilog("assign y = a & 8'hFF;");
  assert.deepEqual(kinds(line), [
    ["keyword", "assign"],
    ["identifier", "y"],
    ["operator", "="],
    ["identifier", "a"],
    ["operator", "&"],
    ["number", "8'hFF"],
    ["punctuation", ";"],
  ]);
  // The tokens give back the line exactly.
  assert.equal(line.map((t) => t.text).join(""), "assign y = a & 8'hFF;");
});

test("sized, unsized and fill numbers; identifiers with digits", () => {
  const nums = (src: string) => tokenizeVerilog(src)[0].filter((t) => t.kind === "number").map((t) => t.text);
  assert.deepEqual(nums("x <= 1'b0 + 4'd10 + 32 + 'hA + 'sd3 + 3.5e2 + '1;"), ["1'b0", "4'd10", "32", "'hA", "'sd3", "3.5e2", "'1"]);
  assert.deepEqual(kinds(tokenizeVerilog("reg q1;")[0]), [["keyword", "reg"], ["identifier", "q1"], ["punctuation", ";"]]);
  assert.deepEqual(kinds(tokenizeVerilog("always_ff @(posedge clk) begin")[0]).map(([k]) => k), ["keyword", "punctuation", "keyword", "identifier", "punctuation", "keyword"]);
});

test("directives, system tasks, strings and line comments", () => {
  const [line] = tokenizeVerilog('`timescale 1ns/1ps // units');
  assert.deepEqual(kinds(line)[0], ["directive", "`timescale"]);
  assert.deepEqual(kinds(line).at(-1), ["comment", "// units"]);
  const [d] = tokenizeVerilog('$display("a // not a comment", x);');
  assert.deepEqual(kinds(d).slice(0, 3), [["system", "$display"], ["punctuation", "("], ["string", '"a // not a comment"']]);
  // An unterminated string runs to the end of the line.
  assert.deepEqual(kinds(tokenizeVerilog('"open')[0]), [["string", '"open']]);
});

test("block comments carry across lines", () => {
  const lines = tokenizeVerilog("wire a; /* starts\nstill inside\nends */ wire b;");
  assert.deepEqual(kinds(lines[0]).at(-1), ["comment", "/* starts"]);
  assert.deepEqual(kinds(lines[1]), [["comment", "still inside"]]);
  assert.deepEqual(kinds(lines[2]), [["comment", "ends */"], ["keyword", "wire"], ["identifier", "b"], ["punctuation", ";"]]);
  assert.equal(tokenizeVerilogLine("/* a", false).inBlockComment, true);
  assert.equal(tokenizeVerilogLine("b */", true).inBlockComment, false);
  assert.equal(tokenizeVerilogLine("/* a */ /* b", false).inBlockComment, true);
});

const SRC = ["module top(input a, output y);", "  wire t;", "  assign t = a ^^ 1;", "  assign y = t;", "endmodule"].join("\n");

test("error line: explicit line numbers", () => {
  assert.equal(extractVerilogErrorLine("Syntax error at line 3", SRC), 3);
  assert.equal(extractVerilogErrorLine("top.v:4:12: unexpected token", SRC), 4);
  assert.equal(extractVerilogErrorLine("error (2): missing ;", SRC), 2);
  // A number past the end is not a line of this source.
  assert.equal(extractVerilogErrorLine("line 40", SRC), null);
  assert.equal(extractVerilogErrorLine(null, SRC), null);
  assert.equal(extractVerilogErrorLine("", SRC), null);
});

test("error line: the quoted snippet, near \"…\" first, whitespace and line breaks free", () => {
  assert.equal(extractVerilogErrorLine('Cannot parse Verilog near "^^ 1;"', SRC), 3);
  assert.equal(extractVerilogErrorLine('Cannot parse Verilog near "y = t; endmodule"', SRC), 4);
  assert.equal(extractVerilogErrorLine('Unexpected token "t" in Verilog expression "a ^^ 1"', SRC), 3);
  assert.equal(extractVerilogErrorLine("Verilog port \"y\" has no input/output declaration.", SRC), null);
  assert.equal(extractVerilogErrorLine('Cannot parse Verilog near "nowhere in it"', SRC), null);
  assert.equal(extractVerilogErrorLine("Verilog block must define a module", SRC), null);
});

test("Tab and Shift+Tab indent and outdent the selected lines", () => {
  const v = "a;\nb;\nc;";
  // A caret: two spaces typed at it.
  assert.deepEqual(indentVerilogSelection(v, 1, 1, false), { value: "a  ;\nb;\nc;", selectionStart: 3, selectionEnd: 3 });
  // Lines a and b (the selection ends inside b).
  const r = indentVerilogSelection(v, 0, 4, false);
  assert.deepEqual(r, { value: "  a;\n  b;\nc;", selectionStart: 2, selectionEnd: 8 });
  assert.deepEqual(indentVerilogSelection(r.value, r.selectionStart, r.selectionEnd, true), { value: v, selectionStart: 0, selectionEnd: 4 });
  // A selection ending at the start of a line leaves that line alone.
  assert.equal(indentVerilogSelection(v, 0, 3, false).value, "  a;\nb;\nc;");
  // Shift+Tab with a caret outdents its line; a line with one space loses it; a tab counts as one step.
  assert.deepEqual(indentVerilogSelection("    x;", 5, 5, true), { value: "  x;", selectionStart: 3, selectionEnd: 3 });
  assert.equal(indentVerilogSelection(" x;\n\ty;", 0, 7, true).value, "x;\ny;");
  assert.equal(indentVerilogSelection("x;", 1, 1, true).value, "x;");
});

test("Enter keeps the indentation and steps in after an opener", () => {
  assert.deepEqual(newlineWithIndent("  wire a;", 9), { value: "  wire a;\n  ", selectionStart: 12, selectionEnd: 12 });
  assert.equal(newlineWithIndent("  always @(posedge clk) begin", 29).value, "  always @(posedge clk) begin\n    ");
  assert.equal(newlineWithIndent("module top(", 11).value, "module top(\n  ");
  assert.equal(newlineWithIndent("  case (s)", 10).value, "  case (s)\n    ");
  // A selection is replaced by the break.
  assert.deepEqual(newlineWithIndent("  ab", 3, 4), { value: "  a\n  ", selectionStart: 6, selectionEnd: 6 });
});
