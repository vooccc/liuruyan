use lry_fast::{compact_tree, glob_search, grep_search, GlobRequest, GrepRequest, TreeRequest};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::{self, BufRead, BufWriter, Write};

#[derive(Deserialize)]
struct RpcRequest {
    id: Value,
    op: String,
    #[serde(default)]
    params: Value,
}

#[derive(Serialize)]
struct RpcResponse {
    id: Value,
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

fn dispatch(op: &str, params: Value) -> Result<Value, String> {
    match op {
        "ping" => Ok(serde_json::json!({ "pong": true, "version": env!("CARGO_PKG_VERSION") })),
        "glob" => {
            let req: GlobRequest =
                serde_json::from_value(params).map_err(|e| format!("Invalid glob params: {}", e))?;
            let res = glob_search(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "grep" => {
            let req: GrepRequest =
                serde_json::from_value(params).map_err(|e| format!("Invalid grep params: {}", e))?;
            let res = grep_search(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        "tree" => {
            let req: TreeRequest =
                serde_json::from_value(params).map_err(|e| format!("Invalid tree params: {}", e))?;
            let res = compact_tree(req)?;
            serde_json::to_value(res).map_err(|e| e.to_string())
        }
        _ => Err(format!("Unknown op: {}", op)),
    }
}

fn main() {
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut writer = BufWriter::new(stdout.lock());

    for line_res in stdin.lock().lines() {
        let line = match line_res {
            Ok(l) => l,
            Err(_) => break,
        };
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let resp = match serde_json::from_str::<RpcRequest>(trimmed) {
            Ok(req) => match dispatch(&req.op, req.params) {
                Ok(data) => RpcResponse {
                    id: req.id,
                    ok: true,
                    data: Some(data),
                    error: None,
                },
                Err(err) => RpcResponse {
                    id: req.id,
                    ok: false,
                    data: None,
                    error: Some(err),
                },
            },
            Err(e) => RpcResponse {
                id: Value::Null,
                ok: false,
                data: None,
                error: Some(format!("Malformed JSON request: {}", e)),
            },
        };
        if serde_json::to_writer(&mut writer, &resp).is_err()
            || writer.write_all(b"\n").is_err()
            || writer.flush().is_err()
        {
            break;
        }
    }
}
