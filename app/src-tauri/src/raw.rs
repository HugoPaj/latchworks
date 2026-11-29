// Reader for ngspice binary raw files (real plots, and complex ones from AC analysis).

#[cfg(test)]
use serde_json::{json, Value};

fn find(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    haystack[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

/// The whole file as JSON values: how results were read before they travelled as binary
/// columns. Kept as the reference the new path is compared against, bit for bit.
#[cfg(test)]
pub fn parse(buf: &[u8]) -> Result<Vec<Value>, String> {
    let mut plots = Vec::new();
    let mut pos = 0;
    let marker = b"Binary:\n";
    while pos < buf.len() {
        let Some(m) = find(buf, marker, pos) else { break };
        let header = String::from_utf8_lossy(&buf[pos..m]).replace('\r', "");
        let lines: Vec<&str> = header.lines().collect();
        let field = |key: &str| -> String {
            lines.iter().find_map(|l| l.strip_prefix(key).and_then(|r| r.strip_prefix(':'))).map(|s| s.trim().to_string()).unwrap_or_default()
        };
        let complex = field("Flags").split_whitespace().any(|f| f == "complex");
        if !complex && !field("Flags").split_whitespace().any(|f| f == "real") {
            return Err(format!("Unsupported result type: {}", field("Flags")));
        }
        let width = if complex { 16 } else { 8 };
        let n_vars: usize = field("No. Variables").parse().map_err(|_| "Bad result file header")?;
        let n_points: usize = field("No. Points").parse().map_err(|_| "Bad result file header")?;
        let start_vars = lines.iter().position(|l| l.starts_with("Variables:")).ok_or("Bad result file header")? + 1;
        let vars: Vec<Value> = lines[start_vars..start_vars + n_vars]
            .iter()
            .map(|l| {
                let mut parts = l.split_whitespace();
                parts.next();
                json!({ "name": parts.next().unwrap_or("").to_lowercase(), "type": parts.next().unwrap_or("") })
            })
            .collect();
        let start = m + marker.len();
        let end = start + n_vars * n_points * width;
        if end > buf.len() {
            return Err("The result file is incomplete".into());
        }
        let mut data = vec![Vec::with_capacity(n_points); n_vars];
        // Imaginary parts, only for complex plots (AC analysis).
        let mut imag = vec![Vec::with_capacity(if complex { n_points } else { 0 }); n_vars];
        let mut off = start;
        for _ in 0..n_points {
            for v in 0..n_vars {
                data[v].push(f64::from_le_bytes(buf[off..off + 8].try_into().unwrap()));
                if complex {
                    imag[v].push(f64::from_le_bytes(buf[off + 8..off + 16].try_into().unwrap()));
                }
                off += width;
            }
        }
        if complex {
            plots.push(json!({ "name": field("Plotname"), "vars": vars, "data": data, "imag": imag }));
        } else {
            plots.push(json!({ "name": field("Plotname"), "vars": vars, "data": data }));
        }
        pos = end;
    }
    if plots.is_empty() {
        return Err("The simulator produced no results".into());
    }
    Ok(plots)
}

// ---------- reading a file on disk without loading it ----------

use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

/// Where a plot's numbers are in the file, and what they are.
#[derive(Clone, Debug)]
pub struct PlotInfo {
    pub name: String,
    /// (name, type) per variable; names in lower case.
    pub vars: Vec<(String, String)>,
    pub points: usize,
    pub complex: bool,
    /// Byte offset of the first value.
    pub start: u64,
    /// ngspice had not finished the plot: the point count comes from the file size.
    pub partial: bool,
}

impl PlotInfo {
    fn width(&self) -> usize {
        if self.complex { 16 } else { 8 }
    }
    fn row(&self) -> usize {
        self.vars.len() * self.width()
    }
    /// Bytes of values in the whole plot.
    pub fn bytes(&self) -> u64 {
        (self.points * self.row()) as u64
    }
    /// Bytes one variable takes in a message: real parts, then imaginary parts for complex plots.
    pub fn column_bytes(&self) -> usize {
        self.points * self.width()
    }
}

/// Reads one plot header. `text` is the file up to the marker, `available` the bytes after
/// it. ngspice writes "No. Points: 0" first and fills the real count in when the analysis
/// ends, so a zero means "still running" (or stopped): the count is then what fits.
fn header(text: &str, start: u64, available: u64) -> Result<PlotInfo, String> {
    let text = text.replace('\r', "");
    let lines: Vec<&str> = text.lines().collect();
    let field = |key: &str| -> String {
        lines.iter().find_map(|l| l.strip_prefix(key).and_then(|r| r.strip_prefix(':'))).map(|s| s.trim().to_string()).unwrap_or_default()
    };
    let flags = field("Flags");
    let complex = flags.split_whitespace().any(|f| f == "complex");
    if !complex && !flags.split_whitespace().any(|f| f == "real") {
        return Err(format!("Unsupported result type: {flags}"));
    }
    let n_vars: usize = field("No. Variables").parse().map_err(|_| "Bad result file header")?;
    let declared: usize = field("No. Points").parse().map_err(|_| "Bad result file header")?;
    let start_vars = lines.iter().position(|l| l.starts_with("Variables:")).ok_or("Bad result file header")? + 1;
    if n_vars == 0 || start_vars + n_vars > lines.len() {
        return Err("Bad result file header".into());
    }
    let vars = lines[start_vars..start_vars + n_vars]
        .iter()
        .map(|l| {
            let mut parts = l.split_whitespace();
            parts.next();
            (parts.next().unwrap_or("").to_lowercase(), parts.next().unwrap_or("").to_string())
        })
        .collect();
    let row = (n_vars * if complex { 16 } else { 8 }) as u64;
    let partial = declared == 0;
    let points = if partial { (available / row) as usize } else { declared };
    if points as u64 * row > available {
        return Err("The result file is incomplete".into());
    }
    Ok(PlotInfo { name: field("Plotname"), vars, points, complex, start, partial })
}

fn read_at(file: &mut File, pos: u64, length: usize) -> std::io::Result<Vec<u8>> {
    file.seek(SeekFrom::Start(pos))?;
    let mut buf = vec![0u8; length];
    let mut got = 0;
    while got < length {
        let n = file.read(&mut buf[got..])?;
        if n == 0 {
            break;
        }
        got += n;
    }
    buf.truncate(got);
    Ok(buf)
}

/// The plots of a raw file: headers only. Empty while ngspice has written nothing yet.
pub fn scan(path: &Path) -> Result<Vec<PlotInfo>, String> {
    let marker = b"Binary:\n";
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let size = file.metadata().map_err(|e| e.to_string())?.len();
    let mut plots = Vec::new();
    let mut pos = 0u64;
    while pos < size {
        // Headers are small next to the data, but a plot with thousands of signals has a long one.
        let mut want = 1usize << 16;
        let (chunk, at) = loop {
            let length = (want as u64).min(size - pos) as usize;
            let chunk = read_at(&mut file, pos, length).map_err(|e| e.to_string())?;
            let at = find(&chunk, marker, 0);
            if at.is_some() || chunk.len() as u64 >= size - pos || chunk.len() < length {
                break (chunk, at);
            }
            want *= 4;
        };
        let Some(at) = at else { break };
        let start = pos + (at + marker.len()) as u64;
        let info = header(&String::from_utf8_lossy(&chunk[..at]), start, size - start)?;
        pos = start + info.bytes();
        let partial = info.partial;
        plots.push(info);
        if partial {
            break;
        }
    }
    Ok(plots)
}

/// Copies chosen variables of one plot into `out`, column after column (per variable the
/// real parts, then the imaginary parts of a complex plot). The file is read in pieces and
/// the eight bytes of each value are copied as they are.
pub fn copy_columns(path: &Path, plot: &PlotInfo, vars: &[usize], out: &mut [u8]) -> Result<(), String> {
    if vars.iter().any(|v| *v >= plot.vars.len()) {
        return Err("No such signal in the result".into());
    }
    let (row, points, per) = (plot.row(), plot.points, plot.column_bytes());
    if out.len() != vars.len() * per {
        return Err("The result message is the wrong size".into());
    }
    let width = plot.width();
    let rows_per_chunk = ((8usize << 20) / row).max(1);
    let mut file = File::open(path).map_err(|e| e.to_string())?;
    let mut done = 0;
    while done < points {
        let rows = rows_per_chunk.min(points - done);
        let buf = read_at(&mut file, plot.start + (done * row) as u64, rows * row).map_err(|e| e.to_string())?;
        if buf.len() < rows * row {
            return Err("The result file is incomplete".into());
        }
        for (k, v) in vars.iter().enumerate() {
            let re = k * per + done * 8;
            let im = k * per + points * 8 + done * 8;
            let mut off = v * width;
            for r in 0..rows {
                out[re + r * 8..re + r * 8 + 8].copy_from_slice(&buf[off..off + 8]);
                if plot.complex {
                    out[im + r * 8..im + r * 8 + 8].copy_from_slice(&buf[off + 8..off + 16]);
                }
                off += row;
            }
        }
        done += rows;
    }
    Ok(())
}

/// The last value of the first signal (time, for a transient run) of a plot being written.
pub fn last_sweep_value(path: &Path, plot: &PlotInfo) -> Option<f64> {
    if plot.points == 0 {
        return None;
    }
    let mut file = File::open(path).ok()?;
    let buf = read_at(&mut file, plot.start + ((plot.points - 1) * plot.row()) as u64, 8).ok()?;
    Some(f64::from_le_bytes(buf.try_into().ok()?))
}
