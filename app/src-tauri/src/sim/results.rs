//! Results: the message for what a run wrote, large results kept on disk with their signals
//! fetched as needed, and releasing them.

use super::*;

/// A message from a header and its columns, in order.
pub(super) fn rebuild(header: &Value, columns: &[Vec<f64>]) -> Vec<u8> {
    let total: usize = columns.iter().map(|c| c.len() * 8).sum();
    let (mut frame, mut at) = wire::frame(header, total);
    for c in columns {
        for v in c {
            frame[at..at + 8].copy_from_slice(&v.to_le_bytes());
            at += 8;
        }
    }
    frame
}

/// The message for what a run wrote, and whether its folder must be kept for later requests.
pub(crate) fn result_frame(dir: &Path, raw_file: &Path, log: String, seconds: f64, partial: bool, limit: u64) -> Result<(Vec<u8>, bool), String> {
    let plots = raw::scan(raw_file)?;
    if plots.is_empty() {
        return Err("The simulator produced no results".into());
    }
    let lazy = plots.iter().map(|p| p.bytes()).sum::<u64>() > limit;
    // Small plots (an operating point beside a long transient) always go whole.
    let wanted: Vec<Vec<usize>> = plots.iter().map(|p| if lazy && p.bytes() > wire::SMALL_PLOT_BYTES.min(limit) { vec![0] } else { (0..p.vars.len()).collect() }).collect();
    let id = if lazy {
        let mut all = shared();
        all.last_result += 1;
        Some(all.last_result)
    } else {
        None
    };
    let mut header = json!({
        "ok": true,
        "log": log,
        "seconds": seconds,
        "plots": plots.iter().map(|p| json!({ "name": p.name, "vars": p.vars.iter().map(|(n, t)| json!({ "name": n, "type": t })).collect::<Vec<_>>(), "points": p.points, "complex": p.complex })).collect::<Vec<_>>(),
        "result": id,
        "columns": column_list(&plots, &wanted),
    });
    if partial {
        header["partial"] = Value::Bool(true);
    }
    let frame = fill(raw_file, &plots, &wanted, &header)?;
    if let Some(id) = id {
        shared().results.insert(id, Kept { dir: dir.to_path_buf(), raw_file: raw_file.to_path_buf(), plots });
    }
    Ok((frame, lazy))
}

/// The `columns` entry of a header: per chosen variable the real parts, then the imaginary parts.
pub(super) fn column_list(plots: &[raw::PlotInfo], wanted: &[Vec<usize>]) -> Vec<Value> {
    let mut out = Vec::new();
    for (pi, vars) in wanted.iter().enumerate() {
        for v in vars {
            out.push(json!({ "plot": pi, "variable": v, "length": plots[pi].points }));
            if plots[pi].complex {
                out.push(json!({ "plot": pi, "variable": v, "imag": true, "length": plots[pi].points }));
            }
        }
    }
    out
}

pub(super) fn fill(raw_file: &Path, plots: &[raw::PlotInfo], wanted: &[Vec<usize>], header: &Value) -> Result<Vec<u8>, String> {
    let total: usize = wanted.iter().enumerate().map(|(pi, vars)| vars.len() * plots[pi].column_bytes()).sum();
    let (mut frame, mut at) = wire::frame(header, total);
    for (pi, vars) in wanted.iter().enumerate() {
        let n = vars.len() * plots[pi].column_bytes();
        raw::copy_columns(raw_file, &plots[pi], vars, &mut frame[at..at + n])?;
        at += n;
    }
    Ok(frame)
}

/// Signals of a kept result that were not sent with it.
pub fn result_columns(result: u64, plot: usize, vars: &[usize]) -> Result<Vec<u8>, String> {
    let (raw_file, plots) = {
        let all = shared();
        let kept = all.results.get(&result).ok_or("That result is no longer available. Simulate again.")?;
        (kept.raw_file.clone(), kept.plots.clone())
    };
    if plot >= plots.len() {
        return Err("No such plot in the result".into());
    }
    let wanted: Vec<Vec<usize>> = (0..plots.len()).map(|i| if i == plot { vars.to_vec() } else { Vec::new() }).collect();
    fill(&raw_file, &plots, &wanted, &json!({ "ok": true, "columns": column_list(&plots, &wanted) }))
}

/// The UI no longer shows these results: delete their folders.
pub fn release_results(ids: &[u64]) {
    let gone: Vec<Kept> = {
        let mut all = shared();
        ids.iter().filter_map(|id| all.results.remove(id)).collect()
    };
    for kept in gone {
        let _ = fs::remove_dir_all(kept.dir);
    }
}

/// Deletes every kept result; called when the app closes.
pub fn release_all() {
    let ids: Vec<u64> = shared().results.keys().copied().collect();
    release_results(&ids);
}
