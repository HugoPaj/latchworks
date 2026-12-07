//! gm/ID characterization and inverse sizing: the tables from the sweep, interpolation,
//! sizing from a target and the finger split.

use super::*;

// ---------- gm/ID characterization & inverse sizing ----------

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CharacterizeGmidReq {
    pub(super) pdk_id: String,
    pub(super) device: String,
    pub(super) length: Option<f64>,
    pub(super) vds: Option<f64>,
    pub(super) corner: Option<String>,
    pub(super) temp: Option<f64>,
    pub(super) w: Option<f64>,
    pub(super) steps: Option<usize>,
    pub(super) target_gmid: Option<f64>,
    pub(super) target_id: Option<f64>,
    pub(super) target_gm: Option<f64>,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GmidPoint {
    pub(super) vgs: f64,
    pub(super) id: f64,
    pub(super) id_per_w: f64,
    pub(super) gm: f64,
    pub(super) gds: f64,
    pub(super) gm_id: f64,
    pub(super) gm_ro: f64,
    pub(super) vov: f64,
    pub(super) ft: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GmidTable {
    pub(super) pdk_id: String,
    pub(super) device_id: String,
    pub(super) l: f64,
    pub(super) vds: f64,
    pub(super) corner: String,
    pub(super) points: Vec<GmidPoint>,
    pub(super) w_ref: f64,
    pub(super) source: &'static str,
    /// fT comes from an oxide estimate, not the models: the package declares no `cgg`.
    pub(super) ft_estimated: bool,
    pub(super) vth: f64,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct GmidSizing {
    /// Total width of one instance across its fingers (the package's `w`), µm.
    pub(super) w: f64,
    pub(super) l: f64,
    pub(super) fingers: usize,
    pub(super) w_finger: f64,
    pub(super) m: usize,
    /// The parameters to put on the part, by the package's own names.
    pub(super) params: serde_json::Map<String, Value>,
    pub(super) id: f64,
    pub(super) gm: f64,
    pub(super) gm_id: f64,
    pub(super) ro: f64,
    pub(super) gm_ro: f64,
    pub(super) vov: f64,
    pub(super) vgs: f64,
    pub(super) ft: f64,
    pub(super) ft_estimated: bool,
    pub(super) id_per_w: f64,
    pub(super) warnings: Vec<String>,
}

pub(super) fn clamp_param(def: Option<&Value>, v: f64) -> f64 {
    let Some(def) = def.and_then(|d| d.as_object()) else {
        return v;
    };
    if let Some(choices) = def.get("choices").and_then(|c| c.as_array()) {
        let nums: Vec<f64> = choices.iter().filter_map(|x| x.as_f64()).collect();
        if !nums.is_empty() {
            return nums
                .into_iter()
                .min_by(|a, b| (a - v).abs().partial_cmp(&(b - v).abs()).unwrap_or(std::cmp::Ordering::Equal))
                .unwrap_or(v);
        }
    }
    let mut x = v;
    if let Some(min) = def.get("min").and_then(|m| m.as_f64()) {
        x = x.max(min);
    }
    if let Some(max) = def.get("max").and_then(|m| m.as_f64()) {
        x = x.min(max);
    }
    if def.get("integer").and_then(|b| b.as_bool()) == Some(true) {
        x = x.round();
    } else if let Some(step) = def.get("step").and_then(|s| s.as_f64()).filter(|s| *s > 0.0) {
        x = (x / step).round() * step;
        if let Some(min) = def.get("min").and_then(|m| m.as_f64()) {
            if x < min - 1e-12 {
                x += step;
            }
        }
        if let Some(max) = def.get("max").and_then(|m| m.as_f64()) {
            if x > max + 1e-12 {
                x -= step;
            }
        }
        x = precision_round(x, 10);
    }
    x
}

pub(super) fn min_of(def: Option<&Value>, fallback: f64) -> f64 {
    let Some(def) = def.and_then(|d| d.as_object()) else {
        return fallback;
    };
    if let Some(choices) = def.get("choices").and_then(|c| c.as_array()) {
        let mut nums = choices.iter().filter_map(|x| x.as_f64());
        if let Some(first) = nums.next() {
            return nums.fold(first, f64::min);
        }
    }
    def.get("min")
        .or_else(|| def.get("default"))
        .and_then(|v| v.as_f64())
        .unwrap_or(fallback)
}

pub(super) fn reference_width(dev: &Value) -> f64 {
    let w = dev.get("params").and_then(|p| p.get("w"));
    let w_min = min_of(w, 1.0);
    let w_max = w.and_then(|d| d.get("max")).and_then(|m| m.as_f64()).unwrap_or(10.0);
    clamp_param(w, (w_min * 10.0).max(w_max.min(5.0)))
}

pub(super) fn analytical_cgg(pdk: &Value, dev: &Value, w: f64, l: f64) -> f64 {
    let supply_key = dev["supply"].as_str().unwrap_or_else(|| pdk["defaultSupply"].as_str().unwrap_or("core"));
    let vdd = pdk["supplies"][supply_key]["nominal"]
        .as_f64()
        .or_else(|| pdk["supplies"][pdk["defaultSupply"].as_str().unwrap_or("core")]["nominal"].as_f64())
        .unwrap_or(1.8);
    let tox = (vdd * 2.3e-9).clamp(1.2e-9, 12e-9);
    let cox = (3.9 * 8.854e-12) / tox;
    (2.0 / 3.0) * cox * w * 1e-6 * l * 1e-6 + 0.3e-15 * w
}

pub(super) fn deriv(x: &[f64], y: &[f64], i: usize) -> f64 {
    let a = i.saturating_sub(1);
    let b = (i + 1).min(x.len().saturating_sub(1));
    let dx = x[b] - x[a];
    (y[b] - y[a]) / (if dx == 0.0 { 1e-30 } else { dx })
}

pub(super) fn gmid_table_from_plot(pdk: &Value, dev: &Value, bench: &GmidBench, vars: &[String], data: &[Vec<f64>]) -> Result<GmidTable, String> {
    let col = |name: Option<&str>| -> Option<&[f64]> {
        let name = name?.to_ascii_lowercase();
        let idx = vars
            .iter()
            .position(|v| *v == name)
            .or_else(|| vars.iter().position(|v| *v == format!("v({name})")))?;
        data.get(idx).map(|v| v.as_slice())
    };
    let id_col = col(Some(&bench.id_vec)).ok_or_else(|| format!("The characterisation run did not return {}.", bench.id_vec))?;
    let n = id_col.len() / 2;
    if n < 5 {
        return Err(format!("The characterisation run returned only {} points.", id_col.len()));
    }
    let sweep = data.first().ok_or("Missing sweep vector")?;
    let vgs: Vec<f64> = (0..n)
        .map(|i| if bench.polarity == 1 { sweep[i] } else { bench.vdd - sweep[i] })
        .collect();
    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|a, b| vgs[*a].partial_cmp(&vgs[*b]).unwrap_or(std::cmp::Ordering::Equal));
    let x: Vec<f64> = order.iter().map(|&i| vgs[i]).collect();
    let base = if bench.polarity == 1 { 0 } else { n };
    let other = n - base;
    let id0: Vec<f64> = order.iter().map(|&i| id_col[base + i].abs()).collect();
    let id1: Vec<f64> = order.iter().map(|&i| id_col[other + i].abs()).collect();
    let gm_col = col(bench.gm_vec.as_deref());
    let gds_col = col(bench.gds_vec.as_deref());
    let vth_col = col(bench.vth_vec.as_deref());
    let cgg_cols: Option<(&str, Vec<(&str, &[f64])>)> = bench.cgg.as_ref().and_then(|(expr, names)| {
        let cols: Option<Vec<(&str, &[f64])>> = names.iter().map(|(n, v)| col(Some(v)).map(|c| (n.as_str(), c))).collect();
        cols.map(|c| (expr.as_str(), c))
    });
    let at = |c: Option<&[f64]>, k: usize| -> f64 { c.and_then(|s| s.get(base + order[k])).map(|v| v.abs()).unwrap_or(f64::NAN) };

    let gm: Vec<f64> = (0..n)
        .map(|k| {
            let m = at(gm_col, k);
            if m.is_finite() && m > 0.0 {
                m
            } else {
                deriv(&x, &id0, k).max(0.0)
            }
        })
        .collect();
    let gds: Vec<f64> = (0..n)
        .map(|k| {
            let m = at(gds_col, k);
            if m.is_finite() && m > 0.0 {
                m
            } else {
                ((id1[k] - id0[k]).abs() / 0.02).max(1e-30)
            }
        })
        .collect();

    let mut vth = f64::NAN;
    if let Some(vc) = vth_col {
        let mid = order[(n * 6) / 10];
        vth = vc.get(base + mid).map(|v| v.abs()).unwrap_or(f64::NAN);
    }
    if !vth.is_finite() || vth <= 0.0 || vth > bench.vdd {
        let mut best = 1usize;
        let mut top = f64::NEG_INFINITY;
        for k in 1..(n - 1) {
            let dx = x[k + 1] - x[k - 1];
            let d2 = (gm[k + 1] - gm[k - 1]) / (if dx == 0.0 { 1e-30 } else { dx });
            if d2 > top {
                top = d2;
                best = k;
            }
        }
        vth = x[best];
    }

    // The models' total gate capacitance at point k, or NaN when the run lacks any part of it.
    let cgg_at = |k: usize| -> f64 {
        let Some((expr, cols)) = cgg_cols.as_ref() else { return f64::NAN };
        let mut vars = HashMap::new();
        for (n, c) in cols {
            match c.get(base + order[k]) {
                Some(v) => {
                    vars.insert((*n).to_string(), *v);
                }
                None => return f64::NAN,
            }
        }
        eval_spice_expr(expr, &vars).map(f64::abs).unwrap_or(f64::NAN)
    };
    let cgg_fallback = analytical_cgg(pdk, dev, bench.w, bench.l);
    let mut ft_estimated = false;
    let mut points = Vec::new();
    for k in 0..n {
        let id = id0[k];
        if !(id > 1e-12 * bench.w) || !(gm[k] > 0.0) {
            continue;
        }
        let c = cgg_at(k);
        let simulated = c.is_finite() && c > 0.0;
        if !simulated {
            ft_estimated = true;
        }
        let cgg = if simulated { c } else { cgg_fallback };
        let gm_id = gm[k] / id;
        points.push(GmidPoint {
            vgs: x[k],
            id,
            id_per_w: id / bench.w,
            gm: gm[k],
            gds: gds[k],
            gm_id,
            gm_ro: gm[k] / gds[k],
            vov: x[k] - vth,
            ft: gm[k] / (2.0 * std::f64::consts::PI * cgg),
        });
    }
    if points.len() < 5 {
        return Err(format!("{} conducts too little in this sweep to build a gm/ID table.", dev["label"].as_str().unwrap_or("device")));
    }
    Ok(GmidTable {
        pdk_id: pdk["id"].as_str().unwrap_or("").to_string(),
        device_id: dev["id"].as_str().unwrap_or("").to_string(),
        l: bench.l,
        vds: bench.vds,
        corner: bench.corner.clone(),
        points,
        w_ref: bench.w,
        source: "ngspice",
        ft_estimated,
        vth,
    })
}

pub(super) fn usable_branch(table: &GmidTable) -> Vec<GmidPoint> {
    let mut pts = table.points.clone();
    pts.sort_by(|a, b| a.vgs.partial_cmp(&b.vgs).unwrap_or(std::cmp::Ordering::Equal));
    if pts.is_empty() {
        return pts;
    }
    let mut peak = 0;
    for i in 1..pts.len() {
        if pts[i].gm_id > pts[peak].gm_id {
            peak = i;
        }
    }
    let mut out = vec![pts[peak].clone()];
    for p in pts.into_iter().skip(peak + 1) {
        if p.gm_id < out.last().unwrap().gm_id {
            out.push(p);
        }
    }
    out
}

pub(super) fn interpolate_gmid(table: &GmidTable, gm_id: f64) -> Result<(GmidPoint, Option<&'static str>), String> {
    let br = usable_branch(table);
    if br.is_empty() {
        return Err("The gm/ID table is empty.".into());
    }
    if gm_id >= br[0].gm_id {
        let clamped = if gm_id > br[0].gm_id * 1.0001 { Some("high") } else { None };
        return Ok((br[0].clone(), clamped));
    }
    let last = br.last().unwrap();
    if gm_id <= last.gm_id {
        let clamped = if gm_id < last.gm_id * 0.9999 { Some("low") } else { None };
        return Ok((last.clone(), clamped));
    }
    let mut i = 0;
    while i + 2 < br.len() && br[i + 1].gm_id > gm_id {
        i += 1;
    }
    let a = &br[i];
    let b = &br[i + 1];
    let f = (a.gm_id - gm_id) / (a.gm_id - b.gm_id);
    let lin = |x: f64, y: f64| x + (y - x) * f;
    let log = |x: f64, y: f64| if x > 0.0 && y > 0.0 { (x.ln() + (y.ln() - x.ln()) * f).exp() } else { lin(x, y) };
    Ok((
        GmidPoint {
            vgs: lin(a.vgs, b.vgs),
            id: log(a.id, b.id),
            id_per_w: log(a.id_per_w, b.id_per_w),
            gm: log(a.gm, b.gm),
            gds: log(a.gds, b.gds),
            gm_id,
            gm_ro: lin(a.gm_ro, b.gm_ro),
            vov: lin(a.vov, b.vov),
            ft: log(a.ft, b.ft),
        },
        None,
    ))
}

pub(super) fn size_from_gmid(table: &GmidTable, dev: &Value, target_gmid: f64, target_id: Option<f64>, target_gm: Option<f64>) -> Result<GmidSizing, String> {
    let mut warnings = Vec::new();
    if !(target_gmid > 0.0) {
        return Err("The target gm/ID must be above zero.".into());
    }
    let has_id = target_id.is_some_and(|v| v > 0.0);
    let has_gm = target_gm.is_some_and(|v| v > 0.0);
    if !has_id && !has_gm {
        return Err("Give a target drain current or transconductance above zero.".into());
    }
    let (point, clamped) = interpolate_gmid(table, target_gmid)?;
    if clamped == Some("high") {
        warnings.push(format!("gm/ID of {target_gmid:.1} /V is beyond weak inversion for this device; the highest reachable is {:.1} /V.", point.gm_id));
    }
    if clamped == Some("low") {
        warnings.push(format!("gm/ID of {target_gmid:.1} /V needs more gate voltage than the supply allows; the lowest reachable is {:.1} /V.", point.gm_id));
    }
    let gm_id = point.gm_id;
    let id_target = if has_id { target_id.unwrap() } else { target_gm.unwrap() / gm_id };
    let want_w = id_target / point.id_per_w;
    let label = dev["label"].as_str().unwrap_or("device");
    let w_def = dev["params"].get("w").filter(|v| !v.is_null());
    let mut m = 1usize;
    if let Some(wd) = w_def {
        let wmax = wd["choices"]
            .as_array()
            .and_then(|c| c.iter().filter_map(|x| x.as_f64()).reduce(f64::max))
            .or_else(|| wd["max"].as_f64());
        if let Some(wm) = wmax {
            if want_w > wm {
                m = (want_w / wm).ceil() as usize;
                if let Some(m_max) = dev["params"]["m"]["max"].as_f64().map(|v| v as usize) {
                    if m > m_max {
                        m = m_max;
                        warnings.push(format!("The width needed ({want_w:.2} µm) is more than {label} allows even with {m} in parallel."));
                    }
                }
            }
        }
    }
    let w_inst = want_w / (m as f64);
    let (fingers, w_finger) = finger_split(dev, w_inst, table.w_ref);
    if let Some(wd) = w_def {
        let step = wd["step"].as_f64().unwrap_or(0.0);
        let per = w_inst / (fingers as f64);
        if w_finger > per + (step / 2.0 + 1e-9).max(1e-9) && w_finger <= min_of(Some(wd), 0.0) + 1e-9 {
            warnings.push(format!("The width {per:.3} µm is below the minimum {w_finger} µm; the current rises to keep gm/ID."));
        }
    }
    let w = precision_round(w_finger * (fingers as f64), 10);
    let w_total = w * (m as f64);
    let id_actual = point.id_per_w * w_total;
    if (id_actual - id_target).abs() / id_target > 0.02 {
        warnings.push(format!(
            "With W = {w} µm{}{} the drain current is {:.3} µA.",
            if fingers > 1 { format!(" ({fingers} × {w_finger} µm)") } else { String::new() },
            if m > 1 { format!(" × {m}") } else { String::new() },
            id_actual * 1e6
        ));
    }
    let gm = gm_id * id_actual;
    let gds = point.gds * (w_total / table.w_ref);
    let ro = if gds > 0.0 { 1.0 / gds } else { 1e30 };
    if point.vov < -0.05 && gm_id < 10.0 {
        warnings.push("The device is near threshold at this length; check the result with an operating-point run.".into());
    }
    if table.ft_estimated && table.source == "ngspice" {
        warnings.push(format!("fT is an estimate: {label} declares no gate capacitance (cgg) in its package, so ngspice could not give it. Add cgg to the device's op.values in pdk.json."));
    }
    let mut params = serde_json::Map::new();
    params.insert("w".into(), json!(w));
    params.insert("l".into(), json!(table.l));
    if let Some(fk) = finger_key(dev) {
        params.insert(fk.into(), json!(fingers));
    }
    if !dev["params"]["m"].is_null() {
        params.insert("m".into(), json!(m));
    }
    Ok(GmidSizing {
        w,
        l: table.l,
        fingers,
        w_finger,
        m,
        params,
        id: id_actual,
        gm,
        gm_id,
        ro,
        gm_ro: gm * ro,
        vov: point.vov,
        vgs: point.vgs,
        ft: point.ft,
        ft_estimated: table.ft_estimated,
        id_per_w: point.id_per_w,
        warnings,
    })
}

/// Parameter key carrying a transistor's finger count (`fingerKey` in core/pdk.ts).
pub(super) fn finger_key(dev: &Value) -> Option<&'static str> {
    ["nf", "ng", "fingers", "nfing"].into_iter().find(|k| !dev["params"][*k].is_null())
}

/// Splits one instance's total width into fingers about as wide as the characterised single
/// finger (`fingerSplit` in core/gmid.ts): each finger at least the package's minimum width,
/// the finger count within its limits, the total within the package's maximum.
pub(super) fn finger_split(dev: &Value, w_inst: f64, w_ref: f64) -> (usize, f64) {
    let Some(wd) = dev["params"].get("w").filter(|v| !v.is_null()) else {
        return (1, precision_round(w_inst, 4));
    };
    let wmin = min_of(Some(wd), 0.0);
    let has_choices = wd["choices"].as_array().is_some_and(|c| !c.is_empty());
    let wmax = wd["choices"]
        .as_array()
        .and_then(|c| c.iter().filter_map(|x| x.as_f64()).reduce(f64::max))
        .or_else(|| wd["max"].as_f64());
    let mut fingers = 1usize;
    if let Some(fk) = finger_key(dev) {
        if w_ref > 0.0 {
            let by_ref = (w_inst / w_ref).round().max(1.0);
            let by_min = if wmin > 0.0 { (w_inst / wmin + 1e-9).floor().max(1.0) } else { by_ref };
            fingers = clamp_param(dev["params"].get(fk), by_ref.min(by_min)).round().max(1.0) as usize;
        }
    }
    let mut w_finger = clamp_param(Some(wd), w_inst / (fingers as f64));
    if let (Some(wm), Some(step)) = (wmax, wd["step"].as_f64().filter(|s| *s > 0.0 && !has_choices)) {
        while w_finger * (fingers as f64) > wm + 1e-9 && w_finger - step >= wmin - 1e-12 {
            w_finger = precision_round(w_finger - step, 10);
        }
    }
    (fingers, w_finger)
}

pub(super) fn characterize_once(root: &Path, pdk: &Value, dev: &Value, req: &CharacterizeGmidReq, w_override: Option<f64>) -> Result<GmidTable, String> {
    let mut bench = build_gmid_bench(pdk, dev, w_override.or(req.w), req.length, req.vds, req.corner.as_deref(), req.temp, req.steps, true)?;
    let plots = match run_gmid_ngspice(root, pdk, &req.pdk_id, &bench.netlist) {
        Ok(p) => p,
        Err(e) => {
            if bench.cgg.is_none() {
                return Err(e);
            }
            bench = build_gmid_bench(pdk, dev, w_override.or(req.w), req.length, req.vds, req.corner.as_deref(), req.temp, req.steps, false)?;
            run_gmid_ngspice(root, pdk, &req.pdk_id, &bench.netlist)?
        }
    };
    let dc = plots
        .iter()
        .find(|(name, _, _)| name.to_ascii_lowercase().starts_with("dc"))
        .or_else(|| plots.first())
        .ok_or("The characterisation run returned no results.")?;
    gmid_table_from_plot(pdk, dev, &bench, &dc.1, &dc.2)
}

/// Runs live ngspice gm/ID characterization (and optional width-refinement sizing).
pub fn characterize_gmid(root: &Path, req_val: Value) -> Result<Value, String> {
    let req: CharacterizeGmidReq = serde_json::from_value(req_val).map_err(|e| format!("Invalid gm/ID request: {e}"))?;
    let pdk = read_pdk(root, &req.pdk_id)?;
    let dev = find_mos_device(&pdk, &req.device)?;
    let mut table = characterize_once(root, &pdk, dev, &req, None)?;
    let has_target = req.target_gmid.is_some_and(|g| g > 0.0) && (req.target_id.is_some_and(|i| i > 0.0) || req.target_gm.is_some_and(|g| g > 0.0));
    if has_target {
        let gmid = req.target_gmid.unwrap();
        let mut sizing = size_from_gmid(&table, dev, gmid, req.target_id, req.target_gm)?;
        // The table is taken on one finger: re-characterise at the finger width chosen.
        for _ in 0..4 {
            if (sizing.w_finger - table.w_ref).abs() <= 0.02 * sizing.w_finger {
                break;
            }
            table = characterize_once(root, &pdk, dev, &req, Some(sizing.w_finger))?;
            let next = size_from_gmid(&table, dev, gmid, req.target_id, req.target_gm)?;
            let settled = (next.w - sizing.w).abs() < 1e-12 && next.m == sizing.m && next.fingers == sizing.fingers;
            sizing = next;
            if settled {
                break;
            }
        }
        return Ok(json!({ "table": table, "sizing": sizing }));
    }
    Ok(json!({ "table": table }))
}
