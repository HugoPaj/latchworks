// Measures what it costs to turn a large result file into what the UI receives.
// Not part of the normal test run:
//
//   cargo test --release datapath -- --ignored --nocapture

use crate::raw;
use std::time::Instant;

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
    println!("{:>10} {:>8} {:>9} {:>10} {:>10} {:>10} {:>10}", "points", "signals", "raw MB", "parse s", "to JSON s", "JSON MB", "peak MB");
    for (points, vars) in [(200_000usize, 8usize), (2_000_000, 2), (2_000_000, 8), (2_000_000, 29)] {
        let buf = raw_file(points, vars);
        let t = Instant::now();
        let plots = raw::parse(&buf).expect("parse");
        let parse = t.elapsed().as_secs_f64();
        let t = Instant::now();
        let text = serde_json::to_string(&plots).expect("json");
        let json = t.elapsed().as_secs_f64();
        println!("{:>10} {:>8} {:>9.1} {:>10.3} {:>10.3} {:>10.1} {:>10.0}", points, vars, buf.len() as f64 / 1048576.0, parse, json, text.len() as f64 / 1048576.0, peak_mb());
    }
}
