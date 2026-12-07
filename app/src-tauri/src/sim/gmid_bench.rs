//! The gm/ID test bench: the package's MOS device and its models, the DC sweep netlist and its
//! run on ngspice.

use super::*;

pub(super) fn find_mos_device<'a>(pdk: &'a Value, ref_id: &str) -> Result<&'a Value, String> {
    let target_id = pdk["defaultDevices"][ref_id].as_str().unwrap_or(ref_id);
    let dev = pdk["devices"]
        .as_array()
        .and_then(|arr| arr.iter().find(|d| d["id"].as_str() == Some(target_id)))
        .ok_or_else(|| format!("PDK has no device \"{ref_id}\""))?;
    let kind = dev["kind"].as_str().unwrap_or("");
    if kind != "nmos" && kind != "pmos" {
        return Err(format!("{} is not a MOS transistor; gm/ID sizing needs an NMOS or PMOS.", dev["label"].as_str().unwrap_or(target_id)));
    }
    if dev["params"]["w"].is_null() || dev["params"]["l"].is_null() {
        return Err(format!("{} has no width and length parameters.", dev["label"].as_str().unwrap_or(target_id)));
    }
    Ok(dev)
}

pub(super) fn resolve_model_set_lines(pdk: &Value, dev: &Value, corner: &str) -> Vec<String> {
    let sets = &pdk["simulator"]["ngspice"]["modelSets"];
    let mut done = HashSet::new();
    let mut out = Vec::new();
    fn visit(sets: &Value, name: &str, corner: &str, trail: &mut Vec<String>, done: &mut HashSet<String>, out: &mut Vec<String>) {
        if done.contains(name) || trail.iter().any(|t| t == name) {
            return;
        }
        let Some(set) = sets.get(name) else { return };
        trail.push(name.to_string());
        if let Some(reqs) = set["requires"].as_array() {
            for r in reqs.iter().filter_map(|v| v.as_str()) {
                visit(sets, r, corner, trail, done, out);
            }
        }
        trail.pop();
        done.insert(name.to_string());
        for l in set["lines"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
            out.push(l.to_string());
        }
        for l in set["corners"][corner].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
            out.push(l.to_string());
        }
    }
    let mut trail = Vec::new();
    for m in dev["models"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        visit(sets, m, corner, &mut trail, &mut done, &mut out);
    }
    out
}

pub(super) fn expand_device_spice(dev: &Value, vars: &HashMap<String, f64>, pin_map: &HashMap<String, &str>) -> Result<String, String> {
    let tmpl = dev["spice"].as_str().ok_or("Device missing spice template")?;
    let mut out = String::with_capacity(tmpl.len());
    let mut rest = tmpl;
    while let Some(open) = rest.find('{') {
        out.push_str(&rest[..open]);
        let after = &rest[open + 1..];
        let close = after.find('}').ok_or("Unclosed '{' in device spice template")?;
        let body = &after[..close];
        if body == "name" {
            out.push_str("M1");
        } else if let Some(pin) = body.strip_prefix("pin.") {
            let net = pin_map.get(pin).ok_or_else(|| format!("Missing pin {pin}"))?;
            out.push_str(net);
        } else {
            out.push_str(&fmt_num(eval_spice_expr(body, vars)?));
        }
        rest = &after[close + 1..];
    }
    out.push_str(rest);
    Ok(out)
}

pub(super) struct GmidBench {
    pub(super) netlist: String,
    pub(super) id_vec: String,
    pub(super) gm_vec: Option<String>,
    pub(super) gds_vec: Option<String>,
    pub(super) vth_vec: Option<String>,
    /// The package's total gate capacitance expression (`op.values.cgg`) and the vector of each name in it.
    pub(super) cgg: Option<(String, Vec<(String, String)>)>,
    pub(super) w: f64,
    pub(super) l: f64,
    pub(super) vds: f64,
    pub(super) vdd: f64,
    pub(super) corner: String,
    pub(super) polarity: i8,
}

pub(super) fn build_gmid_bench(pdk: &Value, dev: &Value, w_opt: Option<f64>, l_opt: Option<f64>, vds_opt: Option<f64>, corner_opt: Option<&str>, temp_opt: Option<f64>, steps_opt: Option<usize>, with_caps: bool) -> Result<GmidBench, String> {
    let supply_key = dev["supply"].as_str().unwrap_or_else(|| pdk["defaultSupply"].as_str().unwrap_or("core"));
    let vdd = pdk["supplies"][supply_key]["nominal"]
        .as_f64()
        .or_else(|| pdk["supplies"][pdk["defaultSupply"].as_str().unwrap_or("core")]["nominal"].as_f64())
        .ok_or("PDK has no valid supply voltage")?;
    let l = clamp_param(dev["params"].get("l"), l_opt.unwrap_or_else(|| min_of(dev["params"].get("l"), 0.15)));
    let w = match w_opt {
        Some(wv) => clamp_param(dev["params"].get("w"), wv),
        None => reference_width(dev),
    };
    let vds = vdd.min(vds_opt.unwrap_or(vdd / 2.0).max(0.05));
    let steps = steps_opt.unwrap_or(121).clamp(21, 2001);
    let step = precision_round(vdd / ((steps - 1) as f64), 6);
    let ng = &pdk["simulator"]["ngspice"];
    let default_corner = ng["defaultCorner"].as_str().unwrap_or("tt");
    let corner = corner_opt
        .filter(|c| !ng["corners"][*c].is_null())
        .unwrap_or(default_corner)
        .to_string();
    let temp = temp_opt.unwrap_or_else(|| ng["temperature"]["default"].as_f64().unwrap_or(27.0));
    let nmos = dev["kind"].as_str() == Some("nmos");

    let mut roles: HashMap<&str, &str> = HashMap::new();
    for p in dev["pins"].as_array().into_iter().flatten() {
        if let (Some(role), Some(name)) = (p["role"].as_str(), p["name"].as_str()) {
            roles.insert(role, name);
        }
    }
    let mut pin_map: HashMap<String, &str> = HashMap::new();
    if let Some(p) = roles.get("drain") {
        pin_map.insert((*p).to_string(), "d");
    }
    if let Some(p) = roles.get("gate") {
        pin_map.insert((*p).to_string(), "g");
    }
    if let Some(p) = roles.get("source") {
        pin_map.insert((*p).to_string(), if nmos { "0" } else { "vs" });
    }
    if let Some(p) = roles.get("bulk") {
        pin_map.insert((*p).to_string(), if nmos { "0" } else { "vs" });
    }

    let mut vars: HashMap<String, f64> = HashMap::new();
    if let Some(params) = dev["params"].as_object() {
        for (k, def) in params {
            if let Some(d) = def["default"].as_f64() {
                vars.insert(k.clone(), d);
            }
        }
    }
    vars.insert("w".into(), w);
    vars.insert("l".into(), l);

    let dev_line = expand_device_spice(dev, &vars, &pin_map)?;
    let mut lines = vec![format!("* gmid_{} | {} | corner {corner}", dev["id"].as_str().unwrap_or("dev"), pdk["id"].as_str().unwrap_or(""))];
    for l in ng["corners"][&corner]["lines"].as_array().into_iter().flatten().filter_map(|v| v.as_str()) {
        lines.push(l.to_string());
    }
    lines.extend(resolve_model_set_lines(pdk, dev, &corner));
    lines.push(format!(".temp {}", fmt_num(temp)));
    lines.push(dev_line);
    lines.push(format!("VVD d 0 dc {}", fmt_num(if nmos { vds } else { vdd - vds })));
    lines.push("VVG g 0 dc 0".to_string());
    if !nmos {
        lines.push(format!("VVS vs 0 dc {}", fmt_num(vdd)));
    }

    let (vd_start, vd_stop) = if nmos { (vds, vds + 0.02) } else { (vdd - vds - 0.02, vdd - vds) };
    lines.push(".save all".to_string());

    let mut gm_vec = None;
    let mut gds_vec = None;
    let mut vth_vec = None;
    let mut cgg = None;
    let mut saves = Vec::new();
    if let Some(el_tmpl) = dev["op"]["element"].as_str() {
        let first_letter = dev["spice"].as_str().unwrap_or("x").trim_start().chars().next().unwrap_or('x').to_ascii_lowercase();
        let el = el_tmpl
            .replace("{x}", "xm1")
            .replace("{element}", &format!("{first_letter}m1"))
            .to_ascii_lowercase();
        let op_vals = &dev["op"]["values"];
        if !op_vals["gm"].is_null() {
            let v = format!("@{el}[gm]");
            saves.push(v.clone());
            gm_vec = Some(v);
        }
        if !op_vals["gds"].is_null() {
            let v = format!("@{el}[gds]");
            saves.push(v.clone());
            gds_vec = Some(v);
        }
        if !op_vals["vth"].is_null() {
            let v = format!("@{el}[vth]");
            saves.push(v.clone());
            vth_vec = Some(v);
        }
        // The total gate capacitance as the package declares it (intrinsic plus overlap terms).
        if let Some(expr) = op_vals["cgg"].as_str().filter(|_| with_caps) {
            let names: Vec<(String, String)> = expr_names(expr).into_iter().map(|n| (n.clone(), format!("@{el}[{}]", n.to_ascii_lowercase()))).collect();
            for (_, v) in &names {
                if !saves.contains(v) {
                    saves.push(v.clone());
                }
            }
            cgg = Some((expr.to_string(), names));
        }
    }

    lines.push(format!(".dc VVG 0 {} {} VVD {} {} 0.02", fmt_num(vdd), fmt_num(step), fmt_num(vd_start), fmt_num(vd_stop)));
    if !saves.is_empty() {
        lines.push(format!(".save all {}", saves.join(" ")));
    }
    lines.push(".end".to_string());
    lines.push(String::new());

    Ok(GmidBench {
        netlist: lines.join("\n"),
        id_vec: "i(vvd)".to_string(),
        gm_vec,
        gds_vec,
        vth_vec,
        cgg,
        w,
        l,
        vds,
        vdd,
        corner,
        polarity: if nmos { 1 } else { -1 },
    })
}

pub(super) fn run_gmid_ngspice(root: &Path, pdk: &Value, pdk_id: &str, netlist: &str) -> Result<Vec<(String, Vec<String>, Vec<Vec<f64>>)>, String> {
    let frame = simulate(root, pdk_id, netlist, None);
    let (header, columns) = wire::decode(&frame)?;
    if header["ok"] != true {
        let msg = header["message"].as_str().unwrap_or("ngspice failed");
        let log = header["log"].as_str().unwrap_or("");
        return Err(if log.is_empty() { msg.to_string() } else { format!("{msg}: {log}") });
    }
    let _ = pdk;
    let plots_json = header["plots"].as_array().ok_or("Missing plots")?;
    let mut out = Vec::new();
    for (pi, p) in plots_json.iter().enumerate() {
        let name = p["name"].as_str().unwrap_or("").to_string();
        let vars: Vec<String> = p["vars"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|v| v["name"].as_str().unwrap_or("").to_ascii_lowercase())
            .collect();
        let mut cols = vec![Vec::new(); vars.len()];
        for (ci, c) in header["columns"].as_array().into_iter().flatten().enumerate() {
            if c["plot"].as_u64() == Some(pi as u64) && c["imag"] != true {
                if let Some(vi) = c["variable"].as_u64().map(|x| x as usize) {
                    if vi < cols.len() && ci < columns.len() {
                        cols[vi] = columns[ci].clone();
                    }
                }
            }
        }
        out.push((name, vars, cols));
    }
    Ok(out)
}
