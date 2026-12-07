//! SPICE parameter expressions as gm/ID characterization reads them: number formatting, the
//! evaluator and the names an expression refers to.

use super::*;

pub(super) fn fmt_num(v: f64) -> String {
    let s = format!("{v:.6e}");
    // Parse back and format compactly with ~6 sig digits, matching core/expr.ts fmt()
    let _ = s;
    let rounded: f64 = format!("{v:.5e}").parse().unwrap_or(v);
    if rounded == 0.0 {
        "0".to_string()
    } else {
        let abs = rounded.abs();
        if (1e-4..1e6).contains(&abs) {
            let text = format!("{rounded:.6}");
            text.trim_end_matches('0').trim_end_matches('.').to_string()
        } else {
            format!("{rounded}")
        }
    }
}

pub(super) fn precision_round(v: f64, sig: usize) -> f64 {
    if v == 0.0 || !v.is_finite() {
        return v;
    }
    let mag = v.abs().log10().floor();
    let pow = 10f64.powf((sig as f64) - 1.0 - mag);
    (v * pow).round() / pow
}

#[derive(Clone, Debug, PartialEq)]
pub(super) enum ExprTok {
    Num(f64),
    Ident(String),
    Op(char),
    LParen,
    RParen,
    Comma,
}

pub(super) fn eval_spice_expr(src: &str, vars: &HashMap<String, f64>) -> Result<f64, String> {
    let mut toks = Vec::new();
    let bytes = src.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_whitespace() {
            i += 1;
        } else if b.is_ascii_digit() || b == b'.' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_digit() || bytes[i] == b'.') {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'e' || bytes[i] == b'E') {
                i += 1;
                if i < bytes.len() && (bytes[i] == b'+' || bytes[i] == b'-') {
                    i += 1;
                }
                while i < bytes.len() && bytes[i].is_ascii_digit() {
                    i += 1;
                }
            }
            let num: f64 = src[start..i].parse().map_err(|_| format!("Bad number in {src}"))?;
            toks.push(ExprTok::Num(num));
        } else if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            toks.push(ExprTok::Ident(src[start..i].to_string()));
        } else if matches!(b, b'+' | b'-' | b'*' | b'/') {
            toks.push(ExprTok::Op(b as char));
            i += 1;
        } else if b == b'(' {
            toks.push(ExprTok::LParen);
            i += 1;
        } else if b == b')' {
            toks.push(ExprTok::RParen);
            i += 1;
        } else if b == b',' {
            toks.push(ExprTok::Comma);
            i += 1;
        } else {
            return Err(format!("Cannot parse expression: {src}"));
        }
    }

    struct Parser<'a> {
        toks: &'a [ExprTok],
        pos: usize,
        vars: &'a HashMap<String, f64>,
        src: &'a str,
    }
    impl<'a> Parser<'a> {
        fn peek(&self) -> Option<&ExprTok> {
            self.toks.get(self.pos)
        }
        fn primary(&mut self) -> Result<f64, String> {
            let tok = self.toks.get(self.pos).cloned().ok_or_else(|| format!("Unexpected end of {}", self.src))?;
            self.pos += 1;
            match tok {
                ExprTok::LParen => {
                    let v = self.sum()?;
                    if self.peek() != Some(&ExprTok::RParen) {
                        return Err(format!("Expected ')' in {}", self.src));
                    }
                    self.pos += 1;
                    Ok(v)
                }
                ExprTok::Op('-') => Ok(-self.primary()?),
                ExprTok::Op('+') => self.primary(),
                ExprTok::Num(n) => Ok(n),
                ExprTok::Ident(name) => {
                    if self.peek() == Some(&ExprTok::LParen) {
                        self.pos += 1;
                        let mut args = Vec::new();
                        if self.peek() != Some(&ExprTok::RParen) {
                            args.push(self.sum()?);
                            while self.peek() == Some(&ExprTok::Comma) {
                                self.pos += 1;
                                args.push(self.sum()?);
                            }
                        }
                        if self.peek() != Some(&ExprTok::RParen) {
                            return Err(format!("Expected ')' in {}", self.src));
                        }
                        self.pos += 1;
                        let a0 = args.first().copied().unwrap_or(0.0);
                        let a1 = args.get(1).copied().unwrap_or(0.0);
                        let val = match name.as_str() {
                            "int" => a0.trunc(),
                            "floor" => a0.floor(),
                            "ceil" => a0.ceil(),
                            "min" => args.into_iter().reduce(f64::min).unwrap_or(0.0),
                            "max" => args.into_iter().reduce(f64::max).unwrap_or(0.0),
                            "abs" => a0.abs(),
                            "sqrt" => a0.sqrt(),
                            "exp" => a0.exp(),
                            "ln" => a0.ln(),
                            "log10" => a0.log10(),
                            "pow" => a0.powf(a1),
                            "db" => 20.0 * a0.abs().log10(),
                            _ => return Err(format!("Unknown function \"{name}\" in {}", self.src)),
                        };
                        Ok(val)
                    } else {
                        self.vars.get(&name).copied().ok_or_else(|| format!("Unknown variable \"{name}\" in {}", self.src))
                    }
                }
                _ => Err(format!("Unexpected token in {}", self.src)),
            }
        }
        fn product(&mut self) -> Result<f64, String> {
            let mut v = self.primary()?;
            while let Some(ExprTok::Op(op @ ('*' | '/'))) = self.peek().cloned() {
                self.pos += 1;
                let r = self.primary()?;
                v = if op == '*' { v * r } else { v / r };
            }
            Ok(v)
        }
        fn sum(&mut self) -> Result<f64, String> {
            let mut v = self.product()?;
            while let Some(ExprTok::Op(op @ ('+' | '-'))) = self.peek().cloned() {
                self.pos += 1;
                let r = self.product()?;
                v = if op == '+' { v + r } else { v - r };
            }
            Ok(v)
        }
    }

    let mut p = Parser { toks: &toks, pos: 0, vars, src };
    let v = p.sum()?;
    if p.pos != toks.len() || !v.is_finite() {
        return Err(format!("Invalid expression result in {src}"));
    }
    Ok(v)
}

/// Names an expression refers to (not the functions it calls), as `core/oppoint.ts` reads them.
pub(super) fn expr_names(src: &str) -> Vec<String> {
    let bytes = src.as_bytes();
    let mut out: Vec<String> = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        if b.is_ascii_digit() || b == b'.' {
            // A number, with its exponent (1e3 is not a name).
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'.') {
                i += 1;
            }
        } else if b.is_ascii_alphabetic() || b == b'_' {
            let start = i;
            while i < bytes.len() && (bytes[i].is_ascii_alphanumeric() || bytes[i] == b'_') {
                i += 1;
            }
            let mut j = i;
            while j < bytes.len() && bytes[j].is_ascii_whitespace() {
                j += 1;
            }
            let name = &src[start..i];
            if bytes.get(j) != Some(&b'(') && !out.iter().any(|n| n == name) {
                out.push(name.to_string());
            }
        } else {
            i += 1;
        }
    }
    out
}
