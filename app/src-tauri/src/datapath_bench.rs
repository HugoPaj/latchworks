// Measures what it costs to turn a large result file into what the UI receives, and
// checks that the binary path delivers the same bits as reading the whole file did.
// The measurement is not part of the normal test run:
//
//   cargo test --release datapath -- --ignored --nocapture

use crate::{raw, sim, wire};
use std::path::PathBuf;
use std::time::Instant;

/// A folder of its own for a test, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(tag: &str) -> Scratch {
        let dir = std::env::temp_dir().join(format!("latchworks-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create folder");
        Scratch(dir)
    }
    fn raw(&self, bytes: &[u8]) -> PathBuf {
        let file = self.0.join("out.raw");
        std::fs::write(&file, bytes).expect("write raw file");
        file
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

/// Values that exercise the awkward corners of a double.
fn awkward(i: usize, seed: u64) -> f64 {
    const SPECIAL: [f64; 12] = [0.0, -0.0, 5e-324, -5e-324, f64::MAX, f64::MIN, f64::MIN_POSITIVE, 1.0 / 3.0, -1e-18, f64::INFINITY, f64::NEG_INFINITY, 9007199254740994.0];
    if i < SPECIAL.len() {
        return SPECIAL[i];
    }
    let x = (i as u64 + 1).wrapping_mul(6364136223846793005).wrapping_add(seed.wrapping_mul(1442695040888963407));
    // Any bit pattern that is a finite number.
    let v = f64::from_bits(x);
    if v.is_finite() { v } else { (x >> 12) as f64 * 1e-9 }
}

/// A file with a complex AC plot, an operating point and a transient plot, as ngspice writes them.
fn mixed_file(points: usize, declared: usize) -> Vec<u8> {
    let mut buf = Vec::new();
    buf.extend_from_slice(b"Title: t\nDate: d\nPlotname: AC Analysis\nFlags: complex\nNo. Variables: 3\nNo. Points: 7       \nVariables:\n\t0\tfrequency\tfrequency\n\t1\tv(out)\tvoltage\n\t2\ti(vv1)\tcurrent\nBinary:\n");
    for p in 0..7 {
        for v in 0..3 {
            buf.extend_from_slice(&awkward(p * 3 + v, 1).to_le_bytes());
            buf.extend_from_slice(&awkward(p * 3 + v, 2).to_le_bytes());
        }
    }
    buf.extend_from_slice(b"Title: t\nDate: d\nPlotname: Operating Point\nFlags: real\nNo. Variables: 2\nNo. Points: 1       \nVariables:\n\t0\tv(out)\tvoltage\n\t1\tv(in)\tvoltage\nBinary:\n");
    buf.extend_from_slice(&0.9f64.to_le_bytes());
    buf.extend_from_slice(&(1.0f64 / 7.0).to_le_bytes());
    buf.extend_from_slice(format!("Title: t\nDate: d\nPlotname: Transient Analysis\nFlags: real\nNo. Variables: 4\nNo. Points: {declared:<8}\nVariables:\n\t0\ttime\ttime\n\t1\tV(OUT)\tvoltage\n\t2\tv(in)\tvoltage\n\t3\ti(vv1)\tcurrent\nBinary:\n").as_bytes());
    for p in 0..points {
        for v in 0..4 {
            let x = if v == 0 { p as f64 * 1e-12 } else { awkward(p, 10 + v as u64) };
            buf.extend_from_slice(&x.to_le_bytes());
        }
    }
    buf
}

/// Column `variable` of `plot` (real or imaginary part) of a decoded message, as bit patterns.
fn bits_of(header: &serde_json::Value, columns: &[Vec<f64>], plot: usize, variable: usize, imag: bool) -> Option<Vec<u64>> {
    let k = header["columns"].as_array()?.iter().position(|c| c["plot"] == plot && c["variable"] == variable && (c["imag"] == true) == imag)?;
    Some(columns[k].iter().map(|v| v.to_bits()).collect())
}

/// The same column from the old whole-file reader. Its values are f64 held in JSON numbers
/// in memory (not text), so their bits are the file's, except that JSON cannot hold
/// infinities: those are compared against the file directly below.
fn reference_bits(plots: &[serde_json::Value], plot: usize, variable: usize, imag: bool) -> Vec<Option<u64>> {
    plots[plot][if imag { "imag" } else { "data" }][variable].as_array().expect("column").iter().map(|v| v.as_f64().map(f64::to_bits)).collect()
}

#[test]
fn binary_results_match_the_file_bit_for_bit() {
    let scratch = Scratch::new("bits");
    let buf = mixed_file(3000, 3000);
    let file = scratch.raw(&buf);
    let reference = raw::parse(&buf).expect("parse");
    let same = |got: Vec<u64>, plot: usize, variable: usize, imag: bool| {
        let want = reference_bits(&reference, plot, variable, imag);
        assert_eq!(got.len(), want.len());
        for (i, (g, w)) in got.iter().zip(&want).enumerate() {
            match w {
                Some(w) => assert_eq!(g, w, "plot {plot} variable {variable} point {i}"),
                // serde_json turns infinities into null; the message must still carry them.
                None => assert!(!f64::from_bits(*g).is_finite(), "plot {plot} variable {variable} point {i}"),
            }
        }
    };

    // Everything in one message.
    let (frame, lazy) = sim::result_frame(&scratch.0, &file, "the log".into(), 1.5, false, u64::MAX).expect("frame");
    assert!(!lazy);
    let (header, columns) = wire::decode(&frame).expect("decode");
    assert_eq!(header["ok"], true);
    assert_eq!(header["log"], "the log");
    assert_eq!(header["result"], serde_json::Value::Null);
    assert_eq!(header["plots"][2]["vars"][1]["name"], "v(out)", "names are lower case");
    assert_eq!(header["plots"][2]["points"], 3000);
    for (plot, vars, complex) in [(0, 3, true), (1, 2, false), (2, 4, false)] {
        for v in 0..vars {
            same(bits_of(&header, &columns, plot, v, false).expect("column"), plot, v, false);
            if complex {
                same(bits_of(&header, &columns, plot, v, true).expect("imaginary column"), plot, v, true);
            }
        }
    }
    // The transient plot against the bytes of the file itself, infinities and all.
    let start = buf.len() - 3000 * 4 * 8;
    for v in 0..4 {
        let got = bits_of(&header, &columns, 2, v, false).unwrap();
        for (p, g) in got.iter().enumerate() {
            let at = start + (p * 4 + v) * 8;
            assert_eq!(*g, u64::from_le_bytes(buf[at..at + 8].try_into().unwrap()));
        }
    }

    // A large result: the sweep first, signals on request.
    let (frame, lazy) = sim::result_frame(&scratch.0, &file, String::new(), 0.0, false, 0).expect("frame");
    assert!(lazy);
    let (header, columns) = wire::decode(&frame).expect("decode");
    let id = header["result"].as_u64().expect("an id to fetch columns under");
    assert_eq!(header["columns"].as_array().unwrap().len(), 4, "one sweep column per plot, two for the complex one");
    same(bits_of(&header, &columns, 2, 0, false).unwrap(), 2, 0, false);
    assert!(bits_of(&header, &columns, 2, 1, false).is_none());
    let (h, c) = wire::decode(&sim::result_columns(id, 2, &[3, 1]).expect("columns")).expect("decode");
    same(bits_of(&h, &c, 2, 3, false).unwrap(), 2, 3, false);
    same(bits_of(&h, &c, 2, 1, false).unwrap(), 2, 1, false);
    let (h, c) = wire::decode(&sim::result_columns(id, 0, &[1]).expect("columns")).expect("decode");
    same(bits_of(&h, &c, 0, 1, false).unwrap(), 0, 1, false);
    same(bits_of(&h, &c, 0, 1, true).unwrap(), 0, 1, true);
    assert!(sim::result_columns(id, 9, &[0]).is_err());
    assert!(sim::result_columns(id, 2, &[4]).is_err());
    sim::release_results(&[id]);
    assert!(sim::result_columns(id, 2, &[1]).is_err(), "a released result is gone");
}

#[test]
fn a_file_still_being_written_gives_its_complete_rows() {
    // ngspice writes "No. Points: 0" until the analysis ends; a stopped run may end mid-row.
    let scratch = Scratch::new("partial");
    let whole = mixed_file(100, 0);
    let file = scratch.raw(&whole[..whole.len() - 8 * 4 * 10 - 13]);
    let plots = raw::scan(&file).expect("scan");
    assert_eq!(plots.len(), 3);
    assert!(plots[2].partial);
    assert_eq!(plots[2].points, 89, "the row that was cut short is dropped");
    assert_eq!(raw::last_sweep_value(&file, &plots[2]), Some(88.0 * 1e-12));
    let (frame, _) = sim::result_frame(&scratch.0, &file, String::new(), 2.0, true, u64::MAX).expect("frame");
    let (header, columns) = wire::decode(&frame).expect("decode");
    assert_eq!(header["partial"], true);
    assert_eq!(header["plots"][2]["points"], 89);
    let got = bits_of(&header, &columns, 2, 2, false).unwrap();
    let want: Vec<u64> = (0..89).map(|p| awkward(p, 12).to_bits()).collect();
    assert_eq!(got, want);
}

#[test]
fn stopping_and_progress_of_unknown_jobs() {
    assert_eq!(sim::job_progress("no such job"), serde_json::Value::Null);
    sim::cancel_jobs(&["not started yet".to_string()]);
    let (header, columns) = wire::decode(&wire::failure("Stopped.", "log", true)).expect("decode");
    assert_eq!(header["cancelled"], true);
    assert!(columns.is_empty());
}

/// A raw file like ngspice writes: one real-valued transient plot.
fn raw_file(points: usize, vars: usize) -> Vec<u8> {
    let mut head = format!("Title: bench\nDate: now\nPlotname: Transient Analysis\nFlags: real\nNo. Variables: {vars}\nNo. Points: {points}\nVariables:\n\t0\ttime\ttime\n");
    for v in 1..vars {
        head.push_str(&format!("\t{v}\tv(n{v})\tvoltage\n"));
    }
    head.push_str("Binary:\n");
    let mut buf = head.into_bytes();
    buf.reserve(points * vars * 8);
    for p in 0..points {
        for v in 0..vars {
            let x = if v == 0 { p as f64 * 1e-12 } else { ((p * (v + 1)) as f64 * 1e-3).sin() * 1.8 };
            buf.extend_from_slice(&x.to_le_bytes());
        }
    }
    buf
}

fn peak_mb() -> f64 {
    std::fs::read_to_string("/proc/self/status")
        .ok()
        .and_then(|s| s.lines().find(|l| l.starts_with("VmHWM:")).and_then(|l| l.split_whitespace().nth(1).and_then(|n| n.parse::<f64>().ok())))
        .map(|kb| kb / 1024.0)
        .unwrap_or(f64::NAN)
}

#[test]
#[ignore]
fn datapath() {
    // LATCHWORKS_BENCH=json measures how results travelled before (the whole file read and
    // turned into JSON text); anything else measures the binary messages. One per process,
    // because the peak memory figure is that of the whole process.
    let old = std::env::var("LATCHWORKS_BENCH").map(|v| v == "json").unwrap_or(false);
    if old {
        println!("{:>10} {:>8} {:>9} {:>10} {:>10} {:>10} {:>10}", "points", "signals", "raw MB", "parse s", "to JSON s", "JSON MB", "peak MB");
    } else {
        println!("{:>10} {:>8} {:>9} {:>10} {:>10} {:>10} {:>10} {:>10} {:>10}", "points", "signals", "raw MB", "whole s", "whole MB", "first s", "first MB", "column s", "peak MB");
    }
    for (points, vars) in [(200_000usize, 8usize), (2_000_000, 2), (2_000_000, 8), (2_000_000, 29)] {
        let buf = raw_file(points, vars);
        let mb = buf.len() as f64 / 1048576.0;
        if old {
            let t = Instant::now();
            let plots = raw::parse(&buf).expect("parse");
            let parse = t.elapsed().as_secs_f64();
            let t = Instant::now();
            let text = serde_json::to_string(&plots).expect("json");
            let json = t.elapsed().as_secs_f64();
            println!("{:>10} {:>8} {:>9.1} {:>10.3} {:>10.3} {:>10.1} {:>10.0}", points, vars, mb, parse, json, text.len() as f64 / 1048576.0, peak_mb());
            continue;
        }
        // The simulator leaves the file on disk; the generator's copy is not part of the path.
        // Releasing a kept result removes its folder, so each size gets its own.
        let scratch = Scratch::new("bench");
        let file = scratch.raw(&buf);
        drop(buf);
        let t = Instant::now();
        let (whole, _) = sim::result_frame(&scratch.0, &file, String::new(), 0.0, false, u64::MAX).expect("frame");
        let whole_s = t.elapsed().as_secs_f64();
        let whole_mb = whole.len() as f64 / 1048576.0;
        drop(whole);
        let t = Instant::now();
        let (first, _) = sim::result_frame(&scratch.0, &file, String::new(), 0.0, false, 0).expect("frame");
        let first_s = t.elapsed().as_secs_f64();
        let id = wire::decode(&first).expect("decode").0["result"].as_u64().expect("id");
        let t = Instant::now();
        let column = sim::result_columns(id, 0, &[vars - 1]).expect("column");
        assert!(column.len() >= points * 8);
        let column_s = t.elapsed().as_secs_f64();
        sim::release_results(&[id]);
        println!("{:>10} {:>8} {:>9.1} {:>10.3} {:>10.1} {:>10.3} {:>10.2} {:>10.3} {:>10.0}", points, vars, mb, whole_s, whole_mb, first_s, first.len() as f64 / 1048576.0, column_s, peak_mb());
    }
}
