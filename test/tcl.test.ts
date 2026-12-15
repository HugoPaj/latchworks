// Unit tests for the Tcl interpreter (core/tcl.ts): Tcl's word and substitution rules, lists,
// expr, control flow, procedures and variables, the built-in commands, and errors with their
// line numbers. Expected values are what tclsh 8.6 gives for the same script.

import assert from "node:assert/strict";
import { test } from "node:test";
import { formatDouble, formatList, globMatch, parseList, Tcl, TclError, tclFormat } from "../core/tcl.ts";

/** Runs a script, returning its result and what it printed. */
function tcl(src: string): { result: string; out: string[] } {
  const out: string[] = [];
  const t = new Tcl({ out: (s, _stream, nl) => out.push(nl ? s : `${s}<nonl>`) });
  return { result: t.eval(src), out };
}
const r = (src: string) => tcl(src).result;
const fails = (src: string): TclError => {
  const t = new Tcl();
  try {
    t.eval(src);
  } catch (e) {
    assert.ok(e instanceof TclError, `expected a TclError, got ${e}`);
    return e;
  }
  assert.fail(`expected "${src}" to fail`);
};

test("words: braces keep text, quotes and bare words substitute", () => {
  assert.equal(r("set a 5; set b {$a [x]}"), "$a [x]");
  assert.equal(r('set a 5; set b "a=$a [expr 1+1]"'), "a=5 2");
  assert.equal(r("set a 5; set b x${a}y"), "x5y");
  assert.equal(r("set a 5; set b $a.0"), "5.0");
  assert.equal(r("set b {a {nested} b}"), "a {nested} b");
  assert.equal(r('set b "brace { inside"'), "brace { inside");
  assert.equal(r("set b a\\ b"), "a b");
  assert.equal(r("set b $"), "$");
  assert.equal(r("set b a$"), "a$");
  assert.equal(r('set b "\\t\\x41\\u00e9\\101\\n"'), "\tAéA\n");
  assert.equal(r('set b "x\\\n     y"'), "x y");
  assert.equal(r("set b {a\\\n   b}"), "a b");
  assert.equal(r("set b {a\\}b}"), "a\\}b");
  assert.equal(r("set x [set y 3]"), "3");
  assert.equal(r("set x [list [list a b] c]"), "{a b} c");
  assert.equal(r('set x "a]b"'), "a]b");
  assert.equal(r('set x [set y "a]b"]'), "a]b");
});

test("commands: separators, comments and continuation lines", () => {
  assert.equal(r("set a 1; set b 2\nset c [expr {$a+$b}]"), "3");
  assert.equal(r("# a comment\nset a 1 ;# trailing comment\nset a"), "1");
  assert.equal(r("# comment with continuation \\\nset a 2\nset b 3"), "3");
  assert.equal(r("set a \\\n  7"), "7");
  assert.equal(r("  \n\n set a 1 \n\n"), "1");
  assert.equal(r("list {*}{} a"), "a");
  assert.equal(r("set l {a b c}; list {*}$l d"), "a b c d");
  assert.equal(r("list {*}"), "*");
});

test("variables: arrays, unset, incr, append, upvar, global", () => {
  assert.equal(r("set a(x) 1; set a(y) 2; set k y; set a($k)"), "2");
  assert.equal(r("array set c {p 1 q 2}; lsort [array names c]"), "p q");
  assert.equal(r("array set c {p 1 q 2}; array size c"), "2");
  assert.equal(r("set n 1; incr n; incr n 5"), "7");
  assert.equal(r("incr fresh"), "1");
  assert.equal(r("set s a; append s b c"), "abc");
  assert.equal(r("lappend l a {b c}; lappend l d"), "a {b c} d");
  assert.equal(r("set a 1; unset a; info exists a"), "0");
  assert.equal(r("unset -nocomplain nothing; set ok 1"), "1");
  assert.equal(r("set g 1; proc f {} { global g; incr g }; f; set g"), "2");
  assert.equal(r("proc f {name} { upvar $name v; set v 9 }; f out; set out"), "9");
  assert.equal(r("set ::top 4; proc f {} { return $::top }; f"), "4");
  assert.equal(r("proc f {} { uplevel 1 {set made 3} }; f; set made"), "3");
  assert.match(fails("set nope").message, /can't read "nope": no such variable/);
  assert.match(fails("set a(x) 1; set a").message, /variable is array/);
  assert.match(fails("set a 1; set a(x) 2").message, /variable isn't array/);
});

test("expr: arithmetic, integers and doubles", () => {
  assert.equal(r("expr {7/2}"), "3");
  assert.equal(r("expr {-7/2}"), "-4");
  assert.equal(r("expr {-7%3}"), "2");
  assert.equal(r("expr {7/2.0}"), "3.5");
  assert.equal(r("expr {1.0*2}"), "2.0");
  assert.equal(r("expr {2**10}"), "1024");
  assert.equal(r("expr {2**3**2}"), "512");
  assert.equal(r("expr {1e20}"), "1e+20");
  assert.equal(r("expr {1.5e-7}"), "1.5e-07");
  assert.equal(r("expr {0.1+0.2}"), "0.30000000000000004");
  assert.equal(r("expr {0x10 + 0b11 + 0o7}"), "26");
  assert.equal(r("expr {-(3+4)*2}"), "-14");
  assert.equal(r("expr {~5}"), "-6");
  assert.equal(r("expr {6 & 3 | 8 ^ 1}"), "11");
  assert.equal(r("expr {1 << 4 >> 1}"), "8");
  assert.equal(r("expr 3 + 4"), "7");
  assert.equal(r('set x 3; expr "$x * 2"'), "6");
  assert.match(fails("expr {1/0}").message, /divide by zero/);
  assert.equal(r("expr {1.0/0}"), "Inf");
  assert.match(fails("expr {1 +}").message, /missing operand|syntax/);
  assert.match(fails('expr {"a" + 1}').message, /non-numeric string "a"/);
});

test("expr: comparisons, logic, strings and the ternary", () => {
  assert.equal(r('set n VGND; expr {$n eq "VGND" ? "ground" : "power"}'), "ground");
  assert.equal(r('set n VDPWR; expr {$n eq "VGND" ? "ground" : "power"}'), "power");
  assert.equal(r('expr {"abc" ne "abd"}'), "1");
  assert.equal(r("expr {10 > 9}"), "1");
  assert.equal(r('expr {"10" < "9"}'), "0");
  assert.equal(r('expr {"b" > "a"}'), "1");
  assert.equal(r("expr {1 == 1.0}"), "1");
  assert.equal(r("expr {!0 && (1 || [error never])}"), "1");
  assert.equal(r("expr {0 && [error never]}"), "0");
  assert.equal(r("expr {1 ? 2 : [error never]}"), "2");
  assert.equal(r("expr {true && !false}"), "1");
  assert.equal(r('expr {"b" in {a b c}}'), "1");
  assert.equal(r('expr {"z" ni {a b c}}'), "1");
  assert.equal(r("set a 2; expr {$a > 1 ? $a > 2 ? 3 : 2 : 1}"), "2");
});

test("expr: math functions", () => {
  assert.equal(r("expr {abs(-3)}"), "3");
  assert.equal(r("expr {abs(-3.5)}"), "3.5");
  assert.equal(r("expr {min(3, 1.5, 2)}"), "1.5");
  assert.equal(r("expr {max(3, 7, 2)}"), "7");
  assert.equal(r("expr {int(3.9)}"), "3");
  assert.equal(r("expr {int(-3.9)}"), "-3");
  assert.equal(r("expr {round(2.5)}"), "3");
  assert.equal(r("expr {round(-2.5)}"), "-3");
  assert.equal(r("expr {double(3)}"), "3.0");
  assert.equal(r("expr {sqrt(16)}"), "4.0");
  assert.equal(r("expr {floor(2.7)}"), "2.0");
  assert.equal(r("expr {ceil(2.1)}"), "3.0");
  assert.equal(r("expr {pow(2, 0.5) * pow(2, 0.5)}"), "2.0000000000000004");
  assert.equal(r("expr {hypot(3, 4)}"), "5.0");
  assert.equal(r("expr {fmod(7, 3)}"), "1.0");
  assert.match(fails("expr {nosuch(1)}").message, /nosuch/);
});

test("control flow: if, while, for, foreach, break, continue, switch", () => {
  assert.equal(r("if {1} {set x a} else {set x b}"), "a");
  assert.equal(r("if 0 then {set x a} elseif {2 > 1} then {set x b} else {set x c}"), "b");
  assert.equal(r("if {0} {set x a}"), "");
  assert.equal(r("set i 0; set s 0; while {$i < 5} { incr i; if {$i == 2} continue; if {$i == 4} break; incr s $i }; set s"), "4");
  assert.equal(r("set s {}; for {set i 0} {$i < 3} {incr i} { append s $i }; set s"), "012");
  assert.equal(r("set s {}; foreach {a b} {1 2 3 4 5} { append s $a-$b, }; set s"), "1-2,3-4,5-,");
  assert.equal(r("set s {}; foreach a {1 2} b {x y z} { append s $a$b. }; set s"), "1x.2y.z.");
  assert.equal(r("set s {}; foreach {name x} {\n  VDPWR 1um\n  VGND 4um\n} { lappend s $name $x }; set s"), "VDPWR 1um VGND 4um");
  assert.equal(r("switch -- b { a {set x 1} b {set x 2} default {set x 3} }"), "2");
  assert.equal(r("switch -glob foo.gds { *.lef {set x lef} *.gds {set x gds} }"), "gds");
  assert.equal(r("switch c a - c {set x ac} default {set x d}"), "ac");
  assert.equal(r("switch z a {set x 1} default {set x dflt}"), "dflt");
  assert.match(fails("break").message, /outside of a loop/);
});

test("procedures: defaults, args, return, recursion", () => {
  assert.equal(r("proc add {a {b 10}} { expr {$a + $b} }; list [add 1] [add 1 2]"), "11 3");
  assert.equal(r("proc all {first args} { list $first $args }; all 1 2 3"), "1 {2 3}");
  assert.equal(r("proc f {} { return early; set x late }; f"), "early");
  assert.equal(r("proc fact {n} { if {$n <= 1} {return 1}; expr {$n * [fact [expr {$n - 1}]]} }; fact 10"), "3628800");
  assert.equal(r("proc f {} { set local 1 }; f; info exists local"), "0");
  assert.equal(r("proc f {} { return -code error boom }; catch f msg; set msg"), "boom");
  assert.match(fails("proc f {a b} {}; f 1").message, /wrong # args: should be "f a b"/);
  assert.match(fails("proc f {a} {}; f 1 2").message, /wrong # args/);
  assert.equal(r("proc f {} { return }; f"), "");
  assert.equal(r("info procs ad*"), "");
  assert.equal(r("proc add {a b} {}; info args add"), "a b");
});

test("catch and error", () => {
  assert.equal(r("catch {error oops} m; set m"), "oops");
  assert.equal(r("catch {error oops}"), "1");
  assert.equal(r("catch {set x 1}"), "0");
  assert.equal(r("proc f {} { foreach x {1 2} { return 2 } }; catch f r; set r"), "2");
  assert.equal(r("catch {break}"), "3");
  assert.equal(r("catch {continue}"), "4");
  assert.equal(r("catch {error a} m o; lindex $o 1"), "1");
  assert.match(r("catch {nosuchcmd} m; set ::errorInfo"), /invalid command name "nosuchcmd"/);
});

test("lists: building, quoting and the list commands", () => {
  assert.deepEqual(parseList("a {b c} \"d e\" f\\ g {}"), ["a", "b c", "d e", "f g", ""]);
  assert.deepEqual(parseList("  a\n b\t{c {d}} "), ["a", "b", "c {d}"]);
  assert.equal(formatList(["a", "b c", "", "x{", "#y", "$z"]), "a {b c} {} x\\{ {#y} {$z}");
  for (const items of [["a b", "{", "}", "\\", "\"", "[x]", "a\nb", "{a} b"], ["end\\"]]) assert.deepEqual(parseList(formatList(items)), items);
  assert.throws(() => parseList("a {b"), /unmatched open brace/);
  assert.throws(() => parseList("{a}b"), /followed by/);
  assert.equal(r("llength {a {b c} d}"), "3");
  assert.equal(r("lindex {a {b c} d} 1"), "b c");
  assert.equal(r("lindex {a {b c} d} end"), "d");
  assert.equal(r("lindex {a {b c} d} end-1"), "b c");
  assert.equal(r("lindex {a {b c} d} 1 0"), "b");
  assert.equal(r("lindex {a b} 5"), "");
  assert.equal(r("lrange {a b c d} 1 end"), "b c d");
  assert.equal(r("linsert {a b} 1 x y"), "a x y b");
  assert.equal(r("lreplace {a b c} 1 1 X Y"), "a X Y c");
  assert.equal(r("lsearch {a b c} c"), "2");
  assert.equal(r("lsearch -all -inline {met1 met2 li} met*"), "met1 met2");
  assert.equal(r("lsort {b A a}"), "A a b");
  assert.equal(r("lsort -decreasing -real {1.5 10 2}"), "10 2 1.5");
  assert.equal(r("lsort -unique {b a b}"), "a b");
  assert.equal(r("lsort -dictionary {x10 x9 X1}"), "X1 x9 x10");
  assert.equal(r("lreverse {1 2 3}"), "3 2 1");
  assert.equal(r("set l {a b}; lset l 1 z; set l"), "a z");
  assert.equal(r("lassign {1 2 3} a b; list $a $b"), "1 2");
  assert.equal(r("lrepeat 2 a b"), "a b a b");
  assert.equal(r("concat {a b} { c } {} d"), "a b c d");
  assert.equal(r("join {a b c} ,"), "a,b,c");
  assert.equal(r("split a,b,,c ,"), "a b {} c");
  assert.equal(r("split abc {}"), "a b c");
});

test("string commands", () => {
  assert.equal(r("string length héllo"), "5");
  assert.equal(r("string index abc end"), "c");
  assert.equal(r("string range abcdef 1 3"), "bcd");
  assert.equal(r("string toupper abc"), "ABC");
  assert.equal(r("string trim {  x  }"), "x");
  assert.equal(r("string trimright 2um um"), "2");
  assert.equal(r("string equal -nocase AB ab"), "1");
  assert.equal(r("string compare a b"), "-1");
  assert.equal(r("string first b abcb"), "1");
  assert.equal(r("string last b abcb"), "3");
  assert.equal(r("string last a abc -1"), "-1");
  assert.equal(r("string match {*.gd?} top.gds"), "1");
  assert.equal(r("string match {[a-c]x} bx"), "1");
  assert.equal(r("string map {um {} . _} 2.5um"), "2_5");
  assert.equal(r("string repeat ab 3"), "ababab");
  assert.equal(r("string reverse abc"), "cba");
  assert.equal(r("string replace abcdef 1 2 XY"), "aXYdef");
  assert.equal(r("string is integer 42"), "1");
  assert.equal(r("string is double 2um"), "0");
  assert.equal(r("string is integer -strict {}"), "0");
  assert.equal(r("string is boolean yes"), "1");
  assert.ok(globMatch("a\\*b", "a*b"));
  assert.ok(!globMatch("a\\*b", "axb"));
});

test("format, subst, puts, regexp, info", () => {
  assert.equal(tclFormat("%5.2f|%-4d|%04d|%x|%X|%o|%c|%s|%%", ["3.14159", "42", "7", "255", "255", "8", "65", "hi"]), " 3.14|42  |0007|ff|FF|10|A|hi|%");
  assert.equal(tclFormat("%e %g %g %g %.3s %+d", ["12345.678", "0.0001", "1e-5", "123456789", "abcdef", "5"]), "1.234568e+04 0.0001 1e-05 1.23457e+08 abc +5");
  assert.equal(tclFormat("%*d|%-*s|", ["4", "1", "3", "a"]), "   1|a  |");
  assert.throws(() => tclFormat("%d", ["1.5"]), /expected integer/);
  assert.throws(() => tclFormat("%d %d", ["1"]), /not enough arguments/);
  assert.equal(r("set a 1; subst {a=$a [expr 2+2] \\t}"), "a=1 4 \t");
  assert.deepEqual(tcl("puts hello; puts -nonewline x; puts stdout y").out, ["hello", "x<nonl>", "y"]);
  assert.equal(r("regexp {(\\d+)um} 12um all n; set n"), "12");
  assert.equal(r("set n keep; regexp {(\\d+)um} nope all n; set n"), "keep");
  assert.equal(r("catch {regexp {[} x} m; list [string match {*regular expression*} $m]"), "1");
  assert.equal(r("regsub -all {o} foo 0"), "f00");
  assert.equal(r("regsub {(a)(b)} xab {\\2\\1&}"), "xbaab");
  assert.equal(r("info exists nothing"), "0");
  assert.ok(r("info commands").split(" ").includes("foreach"));
  assert.equal(r("rename set put; put a 3"), "3");
  assert.equal(formatDouble(100), "100.0");
  assert.equal(formatDouble(1e16), "10000000000000000.0");
  assert.equal(formatDouble(1e17), "1e+17");
  assert.equal(formatDouble(0.0001), "0.0001");
  assert.equal(formatDouble(0.00001), "1e-05");
});

test("errors carry the line they come from and Tcl's trace", () => {
  const e = fails("set a 1\nset b 2\n\nnosuch $a\nset c 3");
  assert.equal(e.line, 4);
  assert.match(e.message, /invalid command name "nosuch"/);
  // In a procedure: the line of the failing command in the file, and the call in the trace.
  const p = fails("proc draw {name} {\n  set x 1\n  paint $name\n}\nforeach n {a b} {\n  draw $n\n}");
  assert.equal(p.line, 3);
  assert.match(p.errorInfo, /while executing\n"paint \$name"\n {4}\(procedure "draw" line 3\)\n {4}invoked from within\n"draw \$n"\n {4}\("foreach" body line 2\)/);
  // Parse errors.
  assert.equal(fails("set a 1\nset b {unclosed\n").line, 2);
  assert.match(fails("set b {x}y").message, /extra characters after close-brace/);
  assert.match(fails('set b "x"y').message, /extra characters after close-quote/);
  assert.match(fails("set b [list a").message, /missing close-bracket/);
  assert.match(fails('set b "abc').message, /missing "/);
  assert.match(fails("set").message, /wrong # args: should be "set varName \?newValue\?"/);
  // A command inside brackets, on a later line of a multi-line command: the line it is on.
  assert.equal(fails("set x [list \\\n  a [nosuch]]").line, 2);
  assert.equal(fails("if {1} {\n  set a 1\n  error here\n}").line, 3);
});

test("run() reports instead of throwing; exit stops quietly; endless loops are stopped", () => {
  const t = new Tcl({ maxSteps: 1000 });
  const bad = t.run("set a 1\nerror {it broke}");
  assert.equal(bad.ok, false);
  if (!bad.ok) {
    assert.equal(bad.error, "it broke");
    assert.equal(bad.line, 2);
  }
  assert.deepEqual(t.run("set z 1; exit; set z 2"), { ok: true, result: "" });
  assert.equal(t.eval("set z"), "1");
  // lrepeat is bounded like a loop: nothing to repeat is empty at once, a list past a million items refused.
  assert.equal(t.eval("lrepeat 100000000000"), "");
  assert.equal(t.eval("llength [lrepeat 3 a b]"), "6");
  const huge = t.run("lrepeat 100000000000 x");
  assert.equal(huge.ok, false);
  if (!huge.ok) assert.match(huge.error, /at most 1000000\): repeat fewer times/);
  const loop = t.run("while 1 {}");
  assert.equal(loop.ok, false);
  if (!loop.ok) assert.match(loop.error, /more than 1,000 commands/);
  assert.match(fails("proc r {} { r }; r").message, /too many nested evaluations/);
});

test("host commands and files", () => {
  const files = new Map<string, string>();
  const dirs = new Set<string>();
  const t = new Tcl({
    fs: {
      cwd: "/w",
      readText: (p) => files.get(p) ?? (() => { throw new TclError(`no file ${p}`); })(),
      write: (p, d) => void files.set(p, String(d)),
      mkdir: (p) => void dirs.add(p),
      exists: (p) => files.has(p) || dirs.has(p),
    },
  });
  t.register("double_it", (argv) => String(Number(argv[1]) * 2));
  assert.equal(t.eval("double_it 21"), "42");
  files.set("lib.tcl", "proc greet {who} { return \"hi $who\" }");
  assert.equal(t.eval("source lib.tcl; greet you"), "hi you");
  t.eval("file mkdir gds");
  assert.ok(dirs.has("gds"));
  assert.equal(t.eval("file exists gds"), "1");
  assert.equal(t.eval("file join gds top.gds"), "gds/top.gds");
  assert.equal(t.eval("file rootname gds/top.gds"), "gds/top");
  assert.equal(t.eval("file extension gds/top.gds"), ".gds");
  assert.equal(t.eval("file tail gds/top.gds"), "top.gds");
  assert.equal(t.eval("file dirname gds/top.gds"), "gds");
  assert.equal(t.eval("pwd"), "/w");
  assert.match(fails("file mkdir x").message, /no file access/);
});
