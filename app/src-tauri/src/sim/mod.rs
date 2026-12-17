// Runs ngspice headless, or the user's own Xyce / VACASK when a cell chooses it.
// Also manages PDK loading (bundled + custom), gm/ID characterization, and active job cleanup.
//
// The module is split by concern: process.rs (jobs and programs), pdk.rs (packages and their
// files), engines.rs (ngspice, Xyce, VACASK), results.rs (result messages and kept results),
// spice_expr.rs, gmid_bench.rs and gmid.rs (gm/ID characterization). Everything is reached as
// `crate::sim::*`, as before the split.

use crate::signoff::{extra_dirs, plain_name};
use crate::versions::run_command_with_timeout;
use crate::{raw, wire};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

mod engines;
mod gmid;
mod gmid_bench;
mod pdk;
mod process;
mod results;
mod spice_expr;

pub use engines::*;
pub use gmid::*;
use gmid_bench::*;
pub use pdk::*;
pub use process::*;
pub use results::*;
use spice_expr::*;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn xspice_digital_models_need_the_digital_code_models() {
        let deck = ".subckt sar5 clk q VPWR VGND\n.model m_inv d_inverter(rise_delay=1e-10)\n.model m_in adc_bridge (in_low=0.3)\n.ends\n";
        assert_eq!(xspice_code_models(deck), vec!["digital.cm"]);
        assert_eq!(xspice_code_models(".MODEL M_DAC DAC_BRIDGE(out_high=1)"), vec!["digital.cm"]);
        // Transistor models, a model named d_something of another type, and comments need none.
        assert!(xspice_code_models(".model nch nmos (level=1)\n.model d_fast d (is=1e-14)\n* .model x d_and(\n").is_empty());
    }

    #[test]
    fn foundry_cell_files_stay_in_the_cells_folder() {
        let dir = std::env::temp_dir().join(format!("latchworks-cells-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pdk-data/demo/tech/cells/bjt")).unwrap();
        fs::write(dir.join("pdk-data/demo/tech/cells/bjt/q.gds"), b"GDS").unwrap();
        fs::write(dir.join("pdk-data/demo/tech/secret.txt"), b"no").unwrap();
        assert_eq!(read_pdk_cell_file(&dir, "demo", "cells/bjt/q.gds").unwrap(), b"GDS");
        assert!(read_pdk_cell_file(&dir, "demo", "cells/../secret.txt").is_err());
        assert!(read_pdk_cell_file(&dir, "demo", "secret.txt").is_err());
        assert!(read_pdk_cell_file(&dir, "demo", "/etc/passwd").is_err());
        assert!(read_pdk_cell_file(&dir, "../demo", "cells/bjt/q.gds").is_err());
        assert!(read_pdk_cell_file(&dir, "demo", "cells/bjt/none.gds").unwrap_err().contains("Reinstall"));
        let _ = fs::remove_dir_all(&dir);
    }

    const PACKED_SAMPLE: &[u8] = &[
        0x1b, 0xc7, 0x32, 0xf8, 0x1d, 0x09, 0x36, 0x4e, 0x71, 0x8f, 0x26, 0x21, 0xbc, 0x3e, 0x4a, 0x73, 0x9b, 0xd3, 0x20, 0x44, 0x53, 0x74, 0x5a, 0xa1, 0x25, 0x8c, 0x4c, 0x1c,
        0x18, 0x0d, 0x5c, 0xa7, 0x02, 0x80, 0xf1, 0xb5, 0x06,
    ];

    #[test]
    fn packed_foundry_cell_files_are_unpacked() {
        let dir = std::env::temp_dir().join(format!("latchworks-packed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("pdk-data/demo/tech/cells")).unwrap();
        // "GDS stand-in\n" x 1000, packed by Node's zlib.brotliCompressSync (quality 11).
        let want: Vec<u8> = b"GDS stand-in\n".repeat(1000);
        fs::write(dir.join("pdk-data/demo/tech/cells/io.gds.br"), PACKED_SAMPLE).unwrap();
        assert_eq!(read_pdk_cell_file(&dir, "demo", "cells/io.gds").unwrap(), want);
        // The plain file wins when both are there.
        fs::write(dir.join("pdk-data/demo/tech/cells/io.gds"), b"plain").unwrap();
        assert_eq!(read_pdk_cell_file(&dir, "demo", "cells/io.gds").unwrap(), b"plain");
        // A damaged copy says what to do.
        fs::write(dir.join("pdk-data/demo/tech/cells/bad.gds.br"), b"\xffnot brotli at all").unwrap();
        assert!(read_pdk_cell_file(&dir, "demo", "cells/bad.gds").unwrap_err().contains("Reinstall"));
        // The packed name itself is not a way around the cells folder.
        assert!(read_pdk_cell_file(&dir, "demo", "cells/../io.gds").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn pdk_id_cannot_traverse_directories() {
        let dir = std::env::temp_dir().join(format!("latchworks-pdk-sec-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        assert!(read_pdk(&dir, "../etc/passwd").is_err());
        assert!(read_pdk(&dir, "a..b").is_err());
        assert!(read_pdk(&dir, ".hidden").is_err());
        let bad_sim = simulate(&dir, "../evil", "* x\n.end\n", None);
        let (h, _) = wire::decode(&bad_sim).unwrap();
        assert_eq!(h["ok"], false);
        assert!(h["message"].as_str().unwrap().contains("Invalid PDK id"));
        let bad_xyce = simulate_xyce(&dir, "../evil", "* x\n.end\n", None);
        let (h2, _) = wire::decode(&bad_xyce).unwrap();
        assert_eq!(h2["ok"], false);
        assert!(h2["message"].as_str().unwrap().contains("Invalid PDK id"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn custom_pdk_save_list_and_delete_roundtrip() {
        let root = std::env::temp_dir().join(format!("latchworks-cpdk-root-{}", std::process::id()));
        let custom = std::env::temp_dir().join(format!("latchworks-cpdk-store-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&custom);
        fs::create_dir_all(root.join("pdks").join("sky130")).unwrap();
        fs::write(root.join("pdks").join("sky130").join("pdk.json"), "{}").unwrap();
        fs::write(root.join("pdks").join("index.json"), "[]").unwrap();
        // No installed plug-in's package in the list (src/plugins.rs).
        let _plugins = crate::plugins::tests::ENV.lock().unwrap_or_else(|e| e.into_inner());
        std::env::set_var("LATCHWORKS_PLUGINS", root.join("no-plugins"));
        std::env::set_var("LATCHWORKS_CUSTOM_PDKS_DIR", &custom);

        let valid_json = json!({
            "format": "latchworks.pdk/0",
            "id": "my-custom-pdk",
            "version": "1.0.0",
            "manifest": {
                "name": "My Custom",
                "foundry": "Test",
                "node": "180nm",
                "licence": "Apache-2.0",
                "upstream": "https://example.invalid",
                "summary": "Test PDK"
            },
            "supplies": { "core": { "label": "1.8 V", "nominal": 1.8, "max": 1.95 } },
            "defaultSupply": "core",
            "defaultDevices": { "nmos": "n1", "pmos": "p1" },
            "devices": [
                { "id": "n1", "kind": "nmos", "label": "N1", "description": "N", "supply": "core", "pins": [], "params": {}, "spice": "M{name} {pin.d} {pin.g} {pin.s} {pin.b} n1", "ratings": { "vgsMax": 1.95, "vdsMax": 1.95 } },
                { "id": "p1", "kind": "pmos", "label": "P1", "description": "P", "supply": "core", "pins": [], "params": {}, "spice": "M{name} {pin.d} {pin.g} {pin.s} {pin.b} p1", "ratings": { "vgsMax": 1.95, "vdsMax": 1.95 } }
            ],
            "simulator": {
                "ngspice": {
                    "corners": { "tt": { "label": "Typ", "lines": [".lib \"{models}/tt.lib\" tt"] } },
                    "defaultCorner": "tt",
                    "temperature": { "default": 27, "min": -40, "max": 125 }
                }
            }
        });
        let saved = save_custom_pdk(&root, Value::String(valid_json.to_string())).unwrap();
        assert_eq!(saved["custom"], true);
        assert_eq!(saved["pdk"]["id"], "my-custom-pdk");

        let listed = list_pdks(&root).unwrap();
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0]["custom"], true);
        assert!(listed[0]["pdk"].get("symbols").is_none());

        // The package's symbols/ files are read in: a .json parsed, a .sym as its text, a broken .json kept as its error.
        let sym_dir = custom.join("my-custom-pdk").join("symbols");
        fs::create_dir_all(&sym_dir).unwrap();
        fs::write(sym_dir.join("nch.json"), r#"{ "shapes": [], "pins": [{ "name": "d", "x": 0, "y": -30 }] }"#).unwrap();
        fs::write(sym_dir.join("pch.sym"), "v {xschem version=3.4.5 file_version=1.2}\nB 5 -2.5 -32.5 2.5 -27.5 {name=D dir=inout}\n").unwrap();
        fs::write(sym_dir.join("bad.json"), "{ nope").unwrap();
        fs::write(sym_dir.join("notes.txt"), "ignored").unwrap();
        let listed = list_pdks(&root).unwrap();
        let symbols = &listed[0]["pdk"]["symbols"];
        assert_eq!(symbols["nch"]["pins"][0]["name"], "d");
        assert!(symbols["pch"]["xschem"].as_str().unwrap().contains("B 5"));
        assert_eq!(symbols["pch"]["file"], "symbols/pch.sym");
        assert!(symbols["bad"]["error"].as_str().unwrap().starts_with("it is not valid JSON"));
        assert_eq!(symbols.as_object().unwrap().len(), 3);
        fs::remove_dir_all(&sym_dir).unwrap();

        // Refuses overwriting bundled PDKs
        let mut bundled = valid_json.clone();
        bundled["id"] = json!("sky130");
        assert!(save_custom_pdk(&root, bundled).is_err());
        assert!(delete_custom_pdk(&root, "sky130").is_err());

        // Refuses shell-exec lines in corners
        let mut evil = valid_json;
        evil["id"] = json!("evil-pdk");
        evil["simulator"]["ngspice"]["corners"]["tt"]["lines"] = json!(["!rm -rf /"]);
        assert!(save_custom_pdk(&root, evil).is_err());

        assert_eq!(delete_custom_pdk(&root, "my-custom-pdk").unwrap()["deleted"], true);
        assert_eq!(delete_custom_pdk(&root, "my-custom-pdk").unwrap()["deleted"], false);
        assert!(list_pdks(&root).unwrap().is_empty());

        std::env::remove_var("LATCHWORKS_CUSTOM_PDKS_DIR");
        std::env::remove_var("LATCHWORKS_PLUGINS");
        let _ = fs::remove_dir_all(&root);
        let _ = fs::remove_dir_all(&custom);
    }

    #[test]
    fn spice_expr_evaluator_matches_core_expr() {
        let mut vars = HashMap::new();
        vars.insert("w".into(), 1.0);
        vars.insert("nf".into(), 3.0);
        let v = eval_spice_expr("int((nf+1)/2)*w/nf*0.29", &vars).unwrap();
        assert!((v - (2.0 * 1.0 / 3.0 * 0.29)).abs() < 1e-12);
    }

    #[test]
    fn gmid_table_and_sizing_from_synthetic_dc_sweep() {
        let pdk = json!({
            "id": "testpdk",
            "supplies": { "core": { "label": "1.8 V", "nominal": 1.8, "max": 1.95 } },
            "defaultSupply": "core",
            "defaultDevices": { "nmos": "nfet" },
            "devices": [{
                "id": "nfet",
                "kind": "nmos",
                "label": "NMOS",
                "supply": "core",
                "pins": [
                    { "name": "d", "role": "drain" },
                    { "name": "g", "role": "gate" },
                    { "name": "s", "role": "source" },
                    { "name": "b", "role": "bulk" }
                ],
                "params": {
                    "w": { "label": "Width", "unit": "um", "default": 1.0, "min": 0.4, "max": 50.0, "step": 0.01 },
                    "l": { "label": "Length", "unit": "um", "default": 0.15, "min": 0.15, "max": 10.0, "step": 0.01 },
                    "m": { "label": "Mult", "unit": "", "default": 1, "min": 1, "max": 100, "step": 1, "integer": true }
                },
                "spice": "M{name} {pin.d} {pin.g} {pin.s} {pin.b} nfet w={w}u l={l}u"
            }],
            "simulator": {
                "ngspice": {
                    "corners": { "tt": { "label": "Typ", "lines": [] } },
                    "defaultCorner": "tt",
                    "temperature": { "default": 27, "min": -40, "max": 125 }
                }
            }
        });
        let dev = find_mos_device(&pdk, "nfet").unwrap();
        let bench = build_gmid_bench(&pdk, dev, None, None, None, None, None, Some(21), true).unwrap();
        assert!(bench.netlist.contains("VVD d 0 dc 0.9"));
        assert!(bench.netlist.contains(".dc VVG 0 1.8"));

        // Synthetic 21*2 point sweep with realistic exponential->quadratic Id(Vgs)
        let n = 21usize;
        let mut sweep = Vec::with_capacity(n * 2);
        let mut id_col = Vec::with_capacity(n * 2);
        for pass in 0..2 {
            for k in 0..n {
                let vg = 1.8 * (k as f64) / ((n - 1) as f64);
                let vov = vg - 0.5;
                let id = if vov <= 0.0 {
                    1e-7 * (vov / 0.05).exp()
                } else {
                    1e-7 + 2e-4 * vov * vov
                };
                sweep.push(vg);
                id_col.push(id * (1.0 + 0.05 * (pass as f64)));
            }
        }
        let vars = vec!["v-sweep".to_string(), "i(vvd)".to_string()];
        let data = vec![sweep, id_col];
        let table = gmid_table_from_plot(&pdk, dev, &bench, &vars, &data).unwrap();
        assert!(table.points.len() >= 5);
        // The package declares no gate capacitance: fT is the oxide estimate, and says so.
        assert!(table.ft_estimated);
        let sizing = size_from_gmid(&table, dev, 10.0, Some(50e-6), None).unwrap();
        assert!(sizing.w >= 0.4 && sizing.m >= 1);
        assert!(sizing.id > 0.0 && sizing.gm > 0.0);
        assert!(sizing.ft_estimated && sizing.warnings.iter().any(|w| w.contains("cgg")));
        assert_eq!(sizing.fingers, 1);

        // With `cgg` (intrinsic plus overlap) in op.values, the bench saves each term and fT is the models'.
        let mut pdk2 = pdk.clone();
        pdk2["devices"][0]["op"] = json!({ "element": "{element}", "values": { "gm": "gm", "gds": "gds", "cgg": "cgg + cgso + cgdo" } });
        pdk2["devices"][0]["params"]["nf"] = json!({ "label": "Fingers", "unit": "", "default": 1, "min": 1, "max": 16, "step": 1, "integer": true });
        let dev2 = find_mos_device(&pdk2, "nfet").unwrap();
        let bench2 = build_gmid_bench(&pdk2, dev2, None, None, None, None, None, Some(21), true).unwrap();
        for v in ["@mm1[cgg]", "@mm1[cgso]", "@mm1[cgdo]"] {
            assert!(bench2.netlist.contains(v), "saves {v}");
        }
        let len = data[0].len();
        let mut vars2 = vars.clone();
        let mut data2 = data.clone();
        for (name, c) in [("@mm1[cgg]", 6e-15), ("@mm1[cgso]", 1e-15), ("@mm1[cgdo]", 1e-15)] {
            vars2.push(name.to_string());
            data2.push(vec![c; len]);
        }
        let table2 = gmid_table_from_plot(&pdk2, dev2, &bench2, &vars2, &data2).unwrap();
        assert!(!table2.ft_estimated);
        let p = &table2.points[table2.points.len() / 2];
        assert!((p.ft - p.gm / (2.0 * std::f64::consts::PI * 8e-15)).abs() < 1e-6 * p.ft);
        // 200 µm at a 5 µm reference: fingers about 5 µm wide, within w.max = 50 µm per instance.
        let big = size_from_gmid(&table2, dev2, 10.0, Some(50e-6 * 200.0 / sizing.w.max(1e-9)), None).unwrap();
        assert!(big.fingers > 1, "{} fingers", big.fingers);
        assert!(big.w <= 50.0 + 1e-9 && big.w_finger >= 0.4 - 1e-9);
        assert!((big.w - big.w_finger * big.fingers as f64).abs() < 1e-9);
        assert_eq!(big.params["nf"], json!(big.fingers));
    }

    #[test]
    fn expression_names_skip_functions_and_numbers() {
        assert_eq!(expr_names("cgg + cgso + cgdo + cgbo"), vec!["cgg", "cgso", "cgdo", "cgbo"]);
        assert_eq!(expr_names("abs(cbe) + 1e-15 + cbex"), vec!["cbe", "cbex"]);
    }

    /// A stand-in Xyce (a shell script): writes the harmonic balance table, or fails.
    #[cfg(unix)]
    #[test]
    fn xyce_runs_from_latchworks_xyce_and_its_table_reaches_the_ui() {
        let dir = std::env::temp_dir().join(format!("latchworks-xyce-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("Xyce");
        crate::write_stand_in(&fake, "#!/bin/sh\nif [ \"$1\" = \"-v\" ]; then echo 'Xyce Release 7.9'; exit 0; fi\nif [ \"$1\" = \"-r\" ] && grep -qi '^.hb' circuit.cir; then echo '-r and -a outputs are not supported for .HB'; exit 1; fi\ngrep -q FAIL circuit.cir && { echo 'bad model card'; exit 3; }\necho 'Index FREQ VR(OUT) VI(OUT)' > circuit.cir.HB.FD.prn\necho '0 0 0.5 0' >> circuit.cir.HB.FD.prn\necho 'Index TIME V(OUT)' > circuit.cir.HB.TD.prn\necho 'Xyce done'\n");
        std::env::set_var("LATCHWORKS_XYCE", &fake);
        assert_eq!(find_xyce().as_deref(), Some(fake.as_path()));
        let info = xyce_info();
        assert_eq!(info["available"], true);
        assert_eq!(info["version"], "Xyce Release 7.9");

        let out = simulate_xyce(&dir, "none", "* hb\n.hb 1e6\n.end\n", Some("xyce-test"));
        let (header, columns) = wire::decode(&out).unwrap();
        assert_eq!(header["ok"], true, "{header}");
        assert!(columns.is_empty());
        assert!(header["files"][XYCE_HB_FD_FILE].as_str().unwrap().contains("VR(OUT)"));
        assert!(header["files"][XYCE_HB_TD_FILE].as_str().unwrap().contains("TIME"));
        assert_eq!(xyce_args(".HB 1e6\n"), vec!["circuit.cir"]);
        assert_eq!(xyce_args(".lin sparcalc=1\n"), vec!["circuit.cir"]);
        assert_eq!(xyce_args(".noise v(out) v1 dec 5 1 1e6\n.print noise inoise onoise\n"), vec!["circuit.cir"]);
        assert_eq!(xyce_args(".tran 1n 1u\n.hbx\n"), vec!["-r", "out.raw", "circuit.cir"]);
        assert!(header["log"].as_str().unwrap().contains("Xyce done"));

        let bad = simulate_xyce(&dir, "none", "* FAIL\n.end\n", None);
        let (header, _) = wire::decode(&bad).unwrap();
        assert_eq!(header["ok"], false);
        assert!(header["message"].as_str().unwrap().contains("Xyce failed"));
        assert!(header["log"].as_str().unwrap().contains("bad model card"));

        std::env::set_var("LATCHWORKS_XYCE", dir.join("nowhere"));
        assert!(find_xyce().is_none());
        let missing = simulate_xyce(&dir, "none", "* x\n.end\n", None);
        let (header, _) = wire::decode(&missing).unwrap();
        assert!(header["message"].as_str().unwrap().contains("Xyce is not installed"));
        assert!(header["message"].as_str().unwrap().contains("LATCHWORKS_XYCE"));
        std::env::remove_var("LATCHWORKS_XYCE");
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn vacask_runs_from_latchworks_vacask_and_parses_version() {
        let dir = std::env::temp_dir().join(format!("latchworks-vacask-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let fake = dir.join("vacask");
        crate::write_stand_in(&fake, "#!/bin/sh\nif [ \"$1\" = \"--version\" ]; then echo 'VACASK 0.2.0'; exit 0; fi\necho 'VACASK failed' >&2; exit 2\n");
        std::env::set_var("LATCHWORKS_VACASK", &fake);
        assert_eq!(find_vacask().as_deref(), Some(fake.as_path()));
        let info = vacask_info();
        assert_eq!(info["available"], true);
        assert_eq!(info["version"], "VACASK 0.2.0");

        let bad = simulate_vacask(&dir, "none", "control\n  analysis op1 op\nendc\n", None);
        let (header, _) = wire::decode(&bad).unwrap();
        assert_eq!(header["ok"], false);
        assert!(header["message"].as_str().unwrap().contains("VACASK failed"));

        // A deck as core/simulator-vacask.ts writes it: the ngspice body rides in an embed block,
        // which must be on disk before VACASK reads its include, and one raw file per analysis,
        // joined in the deck's order. The stand-in fails unless the body is there.
        let raw = |plot: &str, var: &str, values: &[f64]| {
            let mut b = format!("Title: t\nPlotname: {plot}\nFlags: real\nNo. Variables: 1\nNo. Points: {}\nVariables:\n\t0\t{var}\tvoltage\nBinary:\n", values.len()).into_bytes();
            values.iter().for_each(|v| b.extend_from_slice(&v.to_le_bytes()));
            b
        };
        fs::write(dir.join("first.raw"), raw("Operating Point", "out", &[0.5])).unwrap();
        fs::write(dir.join("second.raw"), raw("Transient Analysis", "out", &[0.0, 1.0])).unwrap();
        let src = dir.display();
        crate::write_stand_in(&fake, &format!("#!/bin/sh\ngrep -q '^R1 in out 1k$' circuit.spice || exit 3\ncp '{src}/first.raw' op1.raw\ncp '{src}/second.raw' tran2.raw\n"));
        let deck = "// t\nground 0\ninclude \"circuit.spice\" lang=ngspice\n\ncontrol\n  analysis tran2 tran step=1n stop=2n\n  analysis op1 op\nendc\n\nembed \"circuit.spice\" <<<FILE\n* t\nR1 in out 1k\n.end\n>>>FILE\n";
        assert_eq!(vacask_analysis_names(deck), vec!["tran2", "op1"]);
        let good = simulate_vacask(&dir, "none", deck, None);
        let (header, _) = wire::decode(&good).unwrap();
        assert_eq!(header["ok"], true, "{header}");
        let names: Vec<_> = header["plots"].as_array().unwrap().iter().map(|p| p["name"].as_str().unwrap().to_string()).collect();
        assert_eq!(names, vec!["Transient Analysis", "Operating Point"]);
        // An embed block's name never leaves the folder.
        let elsewhere = dir.join("elsewhere");
        fs::create_dir_all(&elsewhere).unwrap();
        write_vacask_embedded(&elsewhere, "embed \"../escape.spice\" <<<FILE\nx\n>>>FILE\nembed \".hidden\" <<<FILE\nx\n>>>FILE\n").unwrap();
        assert!(!dir.join("escape.spice").exists() && !elsewhere.join(".hidden").exists());
        // No raw file at all: what to read, not an empty result.
        crate::write_stand_in(&fake, "#!/bin/sh\nexit 0\n");
        let (header, _) = wire::decode(&simulate_vacask(&dir, "none", deck, None)).unwrap();
        assert!(header["message"].as_str().unwrap().contains("finished without results"), "{header}");
        std::env::remove_var("LATCHWORKS_VACASK");
        let _ = fs::remove_dir_all(&dir);
    }
}
