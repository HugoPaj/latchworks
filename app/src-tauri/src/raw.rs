// Reader for ngspice binary raw files (real-valued plots).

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
        if !field("Flags").split_whitespace().any(|f| f == "real") {
            return Err(format!("Unsupported result type: {}", field("Flags")));
        }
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
        let end = start + n_vars * n_points * 8;
        if end > buf.len() {
            return Err("The result file is incomplete".into());
        }
        let mut data = vec![Vec::with_capacity(n_points); n_vars];
        let mut off = start;
        for _ in 0..n_points {
            for column in data.iter_mut() {
                column.push(f64::from_le_bytes(buf[off..off + 8].try_into().unwrap()));
                off += 8;
            }
        }
        plots.push(json!({ "name": field("Plotname"), "vars": vars, "data": data }));
        pos = end;
    }
    if plots.is_empty() {
        return Err("The simulator produced no results".into());
    }
    Ok(plots)
}
