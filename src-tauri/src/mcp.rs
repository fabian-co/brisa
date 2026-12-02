//! Servidor MCP (Model Context Protocol) de Brisa.
//!
//! Transporte "Streamable HTTP" mínimo: `POST /mcp` con JSON-RPC y respuesta JSON.
//! Solo escucha en 127.0.0.1, exige `Authorization: Bearer <token>` y rechaza
//! peticiones de navegadores (cabecera Origin) para que una web no pueda usarlo.
//!
//! Las herramientas las ejecuta el frontend (es quien tiene las pestañas y el
//! contenido de la pantalla): Rust emite `mcp://call` y espera `mcp_reply`.

use serde_json::{json, Value};
use std::{
    collections::HashMap,
    io::Read,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager, State};

pub const PORT: u16 = 7823;
const MAX_BODY: u64 = 4 << 20;

const INSTRUCTIONS: &str = "Brisa es la terminal del usuario. Cada pestaña es una sesión con un \
session_id. Usa list_sessions para verlas, read_screen para leer lo que muestra una sesión, \
send_text / send_keys para escribir en ella y wait_for_idle para esperar a que un comando o un \
agente termine. Antes de ejecutar comandos destructivos, pide confirmación al usuario.";

pub struct Mcp {
    pub token: String,
    enabled: AtomicBool,
    error: Mutex<Option<String>>,
    next_id: AtomicU64,
    pending: Mutex<HashMap<u64, mpsc::Sender<(String, bool)>>>,
}

impl Mcp {
    pub fn new(token: String) -> Self {
        Self {
            token,
            enabled: AtomicBool::new(true),
            error: Mutex::new(None),
            next_id: AtomicU64::new(0),
            pending: Mutex::new(HashMap::new()),
        }
    }
}

fn random_token() -> String {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).expect("sin fuente de aleatoriedad");
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// El token se guarda en la carpeta de configuración para que no cambie entre arranques.
pub fn load_or_create_token(app: &AppHandle) -> String {
    let Ok(dir) = app.path().app_config_dir() else { return random_token() };
    let file = dir.join("mcp-token.txt");
    if let Ok(t) = std::fs::read_to_string(&file) {
        let t = t.trim();
        if t.len() >= 32 {
            return t.to_string();
        }
    }
    let token = random_token();
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(&file, &token);
    token
}

pub fn start(app: AppHandle, mcp: Arc<Mcp>) {
    thread::spawn(move || {
        let server = match tiny_http::Server::http(("127.0.0.1", PORT)) {
            Ok(s) => s,
            Err(e) => {
                *mcp.error.lock().unwrap() = Some(format!("No se pudo abrir el puerto {PORT}: {e}"));
                return;
            }
        };
        for req in server.incoming_requests() {
            let (app, mcp) = (app.clone(), mcp.clone());
            thread::spawn(move || handle(&app, &mcp, req));
        }
    });
}

fn header(req: &tiny_http::Request, name: &str) -> Option<String> {
    req.headers()
        .iter()
        .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case(name))
        .map(|h| h.value.as_str().to_string())
}

fn respond(req: tiny_http::Request, status: u16, body: Option<String>) {
    let resp = match body {
        Some(b) => tiny_http::Response::from_string(b)
            .with_header("Content-Type: application/json".parse::<tiny_http::Header>().unwrap()),
        None => tiny_http::Response::from_string(String::new()),
    };
    let _ = req.respond(resp.with_status_code(status));
}

fn error_body(msg: &str) -> Option<String> {
    Some(json!({ "error": msg }).to_string())
}

fn handle(app: &AppHandle, mcp: &Mcp, mut req: tiny_http::Request) {
    // Defensa frente a webs abiertas en el navegador (CSRF / DNS rebinding).
    if header(&req, "Origin").is_some() {
        return respond(req, 403, error_body("Origen no permitido"));
    }
    let host_ok = header(&req, "Host").is_some_and(|h| {
        h == format!("127.0.0.1:{PORT}") || h == format!("localhost:{PORT}")
    });
    if !host_ok {
        return respond(req, 403, error_body("Host no permitido"));
    }
    if !mcp.enabled.load(Ordering::SeqCst) {
        return respond(req, 503, error_body("El servidor MCP está desactivado en la configuración de Brisa"));
    }
    if header(&req, "Authorization").as_deref() != Some(&format!("Bearer {}", mcp.token)) {
        return respond(req, 401, error_body("Token inválido"));
    }
    if req.url().split('?').next() != Some("/mcp") {
        return respond(req, 404, error_body("Ruta no encontrada; usa /mcp"));
    }
    match req.method() {
        tiny_http::Method::Post => {}
        tiny_http::Method::Delete => return respond(req, 200, None),
        _ => {
            let resp = tiny_http::Response::from_string(String::new())
                .with_status_code(405)
                .with_header("Allow: POST, DELETE".parse::<tiny_http::Header>().unwrap());
            let _ = req.respond(resp);
            return;
        }
    }

    let mut body = String::new();
    if req.as_reader().take(MAX_BODY).read_to_string(&mut body).is_err() {
        return respond(req, 400, error_body("Cuerpo ilegible"));
    }
    let msg: Value = match serde_json::from_str(&body) {
        Ok(v) => v,
        Err(_) => {
            let e = json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "JSON inválido" } });
            return respond(req, 400, Some(e.to_string()));
        }
    };

    let reply = match &msg {
        Value::Array(batch) => {
            let out: Vec<Value> = batch.iter().filter_map(|m| process(app, mcp, m)).collect();
            (!out.is_empty()).then(|| Value::Array(out))
        }
        single => process(app, mcp, single),
    };
    match reply {
        Some(v) => respond(req, 200, Some(v.to_string())),
        None => respond(req, 202, None), // solo notificaciones
    }
}

fn process(app: &AppHandle, mcp: &Mcp, msg: &Value) -> Option<Value> {
    let id = msg.get("id").filter(|v| !v.is_null())?.clone(); // sin id = notificación
    let method = msg["method"].as_str().unwrap_or("");
    let params = &msg["params"];

    let result: Result<Value, (i64, String)> = match method {
        "initialize" => Ok(json!({
            "protocolVersion": params["protocolVersion"].as_str().unwrap_or("2025-06-18"),
            "capabilities": { "tools": { "listChanged": false } },
            "serverInfo": { "name": "brisa", "title": "Brisa", "version": env!("CARGO_PKG_VERSION") },
            "instructions": INSTRUCTIONS,
        })),
        "ping" => Ok(json!({})),
        "tools/list" => Ok(json!({ "tools": tools() })),
        "tools/call" => {
            let name = params["name"].as_str().unwrap_or("");
            let args = match &params["arguments"] {
                Value::Null => json!({}),
                v => v.clone(),
            };
            Ok(call_tool(app, mcp, name, args))
        }
        _ => Err((-32601, format!("Método no soportado: {method}"))),
    };

    Some(match result {
        Ok(r) => json!({ "jsonrpc": "2.0", "id": id, "result": r }),
        Err((code, message)) => json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } }),
    })
}

fn tool_result(text: String, is_error: bool) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": is_error })
}

fn call_tool(app: &AppHandle, mcp: &Mcp, name: &str, args: Value) -> Value {
    let known = tools().as_array().unwrap().iter().any(|t| t["name"] == name);
    if !known {
        return tool_result(format!("Herramienta desconocida: {name}"), true);
    }
    let timeout = if name == "wait_for_idle" {
        let ms = args["timeout_ms"].as_u64().unwrap_or(60_000).min(300_000);
        Duration::from_millis(ms + 5_000)
    } else {
        Duration::from_secs(20)
    };

    let id = mcp.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    let (tx, rx) = mpsc::channel();
    mcp.pending.lock().unwrap().insert(id, tx);
    let sent = app.emit("mcp://call", json!({ "reqId": id, "name": name, "args": args }));
    let answer = sent.ok().and_then(|_| rx.recv_timeout(timeout).ok());
    mcp.pending.lock().unwrap().remove(&id);

    match answer {
        Some((text, is_error)) => tool_result(text, is_error),
        None => tool_result("Brisa no respondió a tiempo (¿está la ventana abierta?)".into(), true),
    }
}

fn session_id() -> Value {
    json!({ "type": "integer", "description": "Id de la sesión (ver list_sessions)" })
}

fn tools() -> Value {
    json!([
        {
            "name": "list_sessions",
            "title": "Listar sesiones",
            "description": "Lista las pestañas abiertas en Brisa: id, título, shell, estado (idle | busy | done) y cuál está activa.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "list_shells",
            "title": "Listar shells",
            "description": "Lista las shells instaladas que se pueden abrir (PowerShell, CMD, Git Bash, WSL…) y cuál es la predeterminada.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "create_session",
            "title": "Abrir pestaña",
            "description": "Abre una pestaña nueva y devuelve su session_id.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "shell": { "type": "string", "description": "Id de shell de list_shells; por defecto la predeterminada" },
                    "cwd": { "type": "string", "description": "Directorio inicial (ruta de Windows)" },
                    "focus": { "type": "boolean", "description": "Mostrar la pestaña nueva (por defecto true)" }
                }
            }
        },
        {
            "name": "send_text",
            "title": "Escribir texto",
            "description": "Escribe texto en una sesión como si lo tecleara el usuario y, por defecto, pulsa Enter. Sirve para ejecutar comandos o escribir en programas interactivos como Claude Code.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": session_id(),
                    "text": { "type": "string" },
                    "enter": { "type": "boolean", "description": "Pulsar Enter al final (por defecto true)" }
                },
                "required": ["session_id", "text"]
            }
        },
        {
            "name": "send_keys",
            "title": "Pulsar teclas",
            "description": "Envía teclas especiales en orden: enter, tab, shift+tab, esc, backspace, delete, up, down, left, right, home, end, pageup, pagedown, space, ctrl+<letra> (p. ej. ctrl+c), alt+<tecla>.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": session_id(),
                    "keys": { "type": "array", "items": { "type": "string" }, "minItems": 1 }
                },
                "required": ["session_id", "keys"]
            }
        },
        {
            "name": "read_screen",
            "title": "Leer pantalla",
            "description": "Devuelve el texto que muestra la sesión ahora mismo, opcionalmente con líneas anteriores del historial.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": session_id(),
                    "scrollback": { "type": "integer", "minimum": 0, "maximum": 5000, "description": "Líneas extra del historial por encima de la pantalla (por defecto 0)" }
                },
                "required": ["session_id"]
            },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "wait_for_idle",
            "title": "Esperar a que termine",
            "description": "Espera a que la sesión deje de producir salida durante quiet_ms y devuelve la pantalla. Úsala tras send_text para esperar a un comando o a un agente.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "session_id": session_id(),
                    "quiet_ms": { "type": "integer", "minimum": 200, "maximum": 60000, "description": "Silencio necesario (por defecto 1500)" },
                    "timeout_ms": { "type": "integer", "minimum": 1000, "maximum": 300000, "description": "Espera máxima (por defecto 60000)" }
                },
                "required": ["session_id"]
            },
            "annotations": { "readOnlyHint": true }
        },
        {
            "name": "focus_session",
            "title": "Mostrar pestaña",
            "description": "Cambia a la pestaña indicada.",
            "inputSchema": { "type": "object", "properties": { "session_id": session_id() }, "required": ["session_id"] }
        },
        {
            "name": "close_session",
            "title": "Cerrar pestaña",
            "description": "Cierra una pestaña y termina su proceso. No cierra la última pestaña.",
            "inputSchema": { "type": "object", "properties": { "session_id": session_id() }, "required": ["session_id"] },
            "annotations": { "destructiveHint": true }
        }
    ])
}

// ───────────────────────── comandos para el frontend ─────────────────────────

#[tauri::command]
pub fn mcp_reply(mcp: State<'_, Arc<Mcp>>, req_id: u64, result: String, is_error: bool) {
    if let Some(tx) = mcp.pending.lock().unwrap().remove(&req_id) {
        let _ = tx.send((result, is_error));
    }
}

#[tauri::command]
pub fn mcp_info(mcp: State<'_, Arc<Mcp>>) -> Value {
    json!({
        "url": format!("http://127.0.0.1:{PORT}/mcp"),
        "token": mcp.token,
        "enabled": mcp.enabled.load(Ordering::SeqCst),
        "error": mcp.error.lock().unwrap().clone(),
    })
}

#[tauri::command]
pub fn mcp_set_enabled(mcp: State<'_, Arc<Mcp>>, enabled: bool) {
    mcp.enabled.store(enabled, Ordering::SeqCst);
}
