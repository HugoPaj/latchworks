// Reader for ngspice binary raw files (real plots, and complex ones from AC analysis).

use serde_json::{json, Value};

fn find(haystack: &[u8], needle: &[u8], from: usize) -> Option<usize> {
    haystack[from..].windows(needle.len()).position(|w| w == needle).map(|p| p + from)
}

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
