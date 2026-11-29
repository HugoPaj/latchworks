// How results travel to the UI: one binary message holding a small JSON header followed
// by the signal values as the simulator's own 64-bit floats. The layout is described in
// core/wire.ts, which reads it:
//
//   bytes 0..3   length of the header, little-endian
//   bytes 4..    header, JSON in UTF-8, then zero padding to a multiple of 8
//   then         the columns listed in header.columns, little-endian f64
//
// Values are copied as bytes from the simulator's file; no number is converted on the way.

use serde_json::Value;

/// Results up to this many bytes of values are sent whole. Larger ones send only the
/// first signal of each plot; the rest are fetched when a signal is plotted or measured.
pub const EAGER_BYTES: u64 = 48 << 20;

/// In a large result, plots up to this many bytes of values still go whole.
pub const SMALL_PLOT_BYTES: u64 = 64 << 10;

/// A message with room for `data_bytes` of column data; returns it and where the data starts.
pub fn frame(header: &Value, data_bytes: usize) -> (Vec<u8>, usize) {
    let text = serde_json::to_vec(header).unwrap_or_default();
    let start = (4 + text.len()).div_ceil(8) * 8;
    let mut out = vec![0u8; start + data_bytes];
    out[..4].copy_from_slice(&(text.len() as u32).to_le_bytes());
    out[4..4 + text.len()].copy_from_slice(&text);
    (out, start)
}

/// A message without columns: a failure, or a stop before anything was written.
pub fn failure(message: impl Into<String>, log: impl Into<String>, cancelled: bool) -> Vec<u8> {
    let mut header = serde_json::json!({ "ok": false, "message": message.into(), "log": log.into() });
    if cancelled {
        header["cancelled"] = Value::Bool(true);
    }
    frame(&header, 0).0
}

/// Header and columns of a message. Used by the self-test and the tests; the UI has its own reader.
pub fn decode(buf: &[u8]) -> Result<(Value, Vec<Vec<f64>>), String> {
    let short = || "The result message is incomplete".to_string();
    let length = u32::from_le_bytes(buf.get(..4).ok_or_else(short)?.try_into().unwrap()) as usize;
    let header: Value = serde_json::from_slice(buf.get(4..4 + length).ok_or_else(short)?).map_err(|e| e.to_string())?;
    let mut off = (4 + length).div_ceil(8) * 8;
    let mut columns = Vec::new();
    for c in header["columns"].as_array().into_iter().flatten() {
        let n = c["length"].as_u64().unwrap_or(0) as usize;
        let bytes = buf.get(off..off + n * 8).ok_or_else(short)?;
        columns.push(bytes.chunks_exact(8).map(|b| f64::from_le_bytes(b.try_into().unwrap())).collect());
        off += n * 8;
    }
    Ok((header, columns))
}
