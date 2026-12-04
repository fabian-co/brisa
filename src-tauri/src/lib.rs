//! Backend de Brisa: cada pestaña es una sesión con su propio pseudo-terminal
//! (ConPTY en Windows). La salida se envía al frontend por un `Channel` de Tauri,
//! que es más rápido que los eventos globales.

use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{
        atomic::{AtomicU32, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::Duration,
};
use tauri::{ipc::Channel, Emitter, Manager, RunEvent, State};

mod boot;
mod clipboard;
mod mcp;
mod procs;
mod shells;
mod startup;

struct Session {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    /// PID de la shell y su job, para saber qué procesos siguen en marcha.
    pid: Option<u32>,
    job: Option<Arc<procs::Job>>,
}

#[derive(Default)]
struct Sessions {
    map: Mutex<HashMap<u32, Session>>,
    next_id: AtomicU32,
}

impl Sessions {
    fn take(&self, id: u32) -> Option<Session> {
        self.map.lock().ok()?.remove(&id)
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "event", content = "data", rename_all = "camelCase")]
enum PtyEvent {
    Output(String),
    Exit(Option<u32>),
}

/// Al arrancar, ConPTY pregunta a la terminal la posición del cursor (DSR) y sus
/// atributos (DA1), y la shell no avanza hasta recibir las respuestas. Son las
/// que da xterm.js con la pantalla vacía.
const STARTUP_QUERIES: [(&str, &[u8]); 2] = [
    ("\x1b[6n", b"\x1b[1;1R"),
    ("\x1b[c", b"\x1b[?1;2c"),
];

/// Adónde va la salida de una sesión: al frontend o, si la shell se lanzó antes
/// de que hubiera ventana (ver boot.rs), a un búfer hasta que una pestaña la adopte.
enum Sink {
    Buffer { events: Vec<PtyEvent>, answered: [bool; STARTUP_QUERIES.len()] },
    Channel(Channel<PtyEvent>),
}

pub(crate) struct Output(Mutex<Sink>);

impl Output {
    fn channel(ch: Channel<PtyEvent>) -> Arc<Self> {
        Arc::new(Self(Mutex::new(Sink::Channel(ch))))
    }

    fn buffer() -> Arc<Self> {
        Arc::new(Self(Mutex::new(Sink::Buffer { events: Vec::new(), answered: [false; STARTUP_QUERIES.len()] })))
    }

    /// Envía o guarda el evento. `false` si el frontend ya no escucha.
    fn send(&self, ev: PtyEvent) -> bool {
        let Ok(mut sink) = self.0.lock() else { return false };
        match &mut *sink {
            Sink::Buffer { events, .. } => {
                events.push(ev);
                true
            }
            Sink::Channel(ch) => ch.send(ev).is_ok(),
        }
    }

    /// Mientras no hay terminal conectada, quita de `text` las preguntas de
    /// arranque de ConPTY (para que xterm no las responda otra vez al adoptar la
    /// shell) y devuelve las respuestas que hay que escribir. Cada una, una vez.
    fn answer_startup_queries(&self, text: &mut String) -> Vec<u8> {
        let mut reply = Vec::new();
        let Ok(mut sink) = self.0.lock() else { return reply };
        let Sink::Buffer { answered, .. } = &mut *sink else { return reply };
        for (done, (query, answer)) in answered.iter_mut().zip(STARTUP_QUERIES) {
            if let Some(at) = text.find(query).filter(|_| !*done) {
                text.replace_range(at..at + query.len(), "");
                reply.extend_from_slice(answer);
                *done = true;
            }
        }
        reply
    }

    /// Conecta el frontend: primero recibe lo guardado, en orden, y luego lo nuevo.
    fn attach(&self, ch: Channel<PtyEvent>) {
        let Ok(mut sink) = self.0.lock() else { return };
        if let Sink::Buffer { events, .. } = &mut *sink {
            for ev in events.drain(..) {
                let _ = ch.send(ev);
            }
        }
        *sink = Sink::Channel(ch);
    }
}

fn err<E: std::fmt::Display>(e: E) -> String {
    e.to_string()
}

/// Decodifica todo el UTF-8 completo de `pending` y deja en el búfer
/// cualquier secuencia multibyte que haya quedado cortada entre dos lecturas.
fn drain_utf8(pending: &mut Vec<u8>) -> String {
    let mut out = String::new();
    loop {
        match std::str::from_utf8(pending) {
            Ok(s) => {
                out.push_str(s);
                pending.clear();
                return out;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                out.push_str(std::str::from_utf8(&pending[..valid]).unwrap_or_default());
                match e.error_len() {
                    // Secuencia incompleta al final: esperar a la siguiente lectura.
                    None => {
                        pending.drain(..valid);
                        return out;
                    }
                    Some(len) => {
                        out.push('\u{FFFD}');
                        pending.drain(..valid + len);
                    }
                }
            }
        }
    }
}

/// PowerShell: tras cargar el perfil, envuelve el `prompt` (el de Oh My Posh,
/// Starship… o el normal) para que antes de cada prompt informe del directorio.
/// Se llama primero al prompt original para no alterar `$?`.
const PS_HOOK: &str = r#"
$global:__BrisaPrompt = $function:prompt
function global:prompt {
    $p = & $global:__BrisaPrompt
    $l = $ExecutionContext.SessionState.Path.CurrentLocation
    if ($l.Provider.Name -eq 'FileSystem') {
        [Console]::Write("$([char]27)]9;9;$($l.ProviderPath)$([char]27)\")
    }
    $p
}
"#;

/// Bash (Git Bash, MSYS2, WSL): informa de `$PWD` antes de cada prompt.
const BASH_HOOK: &str = r#"printf '\e]9;9;%s\e\\' "$PWD""#;

/// Base64 de `text` en UTF-16LE, el formato de `powershell -EncodedCommand`.
fn ps_encode(text: &str) -> String {
    const ABC: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let bytes: Vec<u8> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = chunk.iter().enumerate().fold(0u32, |acc, (i, b)| acc | (*b as u32) << (16 - 8 * i));
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(ABC[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}

/// Integración con la shell: cada prompt envía la secuencia OSC 9;9 con el
/// directorio actual (la misma que usa Windows Terminal). Así el frontend sabe
/// en qué carpeta está cada pestaña y puede reabrirla ahí en la próxima sesión.
fn shell_integration(cmd: &mut CommandBuilder, kind: &str) {
    match kind {
        "powershell" | "pwsh" => {
            cmd.args(["-NoExit", "-EncodedCommand", &ps_encode(PS_HOOK)]);
        }
        "cmd" => {
            let prompt = std::env::var("PROMPT").ok().filter(|p| !p.is_empty());
            cmd.env("PROMPT", format!("$e]9;9;$P$e\\{}", prompt.as_deref().unwrap_or("$P$G")));
        }
        "git" | "msys2" | "sh" => cmd.env("PROMPT_COMMAND", BASH_HOOK),
        "wsl" => {
            cmd.env("PROMPT_COMMAND", BASH_HOOK);
            let wslenv = std::env::var("WSLENV").unwrap_or_default();
            let wslenv = if wslenv.is_empty() { "PROMPT_COMMAND".into() } else { format!("{wslenv}:PROMPT_COMMAND") };
            cmd.env("WSLENV", wslenv);
        }
        _ => {}
    }
}

/// Crear el ConPTY y lanzar la shell tarda de 30 a 200 ms. Un comando síncrono
/// de Tauri se ejecuta en el hilo principal y congelaría la ventana (y las
/// demás pestañas que se abren a la vez), así que se hace en un hilo aparte.
#[tauri::command]
async fn pty_spawn(
    state: State<'_, Arc<Sessions>>,
    cols: u16,
    rows: u16,
    shell: Option<shells::Shell>,
    cwd: Option<String>,
    adopt: Option<bool>,
    on_event: Channel<PtyEvent>,
    prespawn: State<'_, boot::Prespawn>,
) -> Result<u32, String> {
    let sessions = state.inner().clone();
    let prespawn = prespawn.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        // La pestaña activa del arranque puede quedarse con la shell que Rust
        // lanzó mientras se creaba la ventana, si es la misma shell y carpeta.
        if adopt == Some(true) {
            let wanted = shell.as_ref().map(|s| s.id.as_str());
            if let Some(id) = prespawn.adopt(&sessions, wanted, cwd.as_deref(), cols, rows, on_event.clone()) {
                return Ok(id);
            }
        }
        spawn_session(&sessions, cols, rows, shell, cwd, Output::channel(on_event))
    })
    .await
    .map_err(err)?
}

pub(crate) fn spawn_session(
    state: &Arc<Sessions>,
    cols: u16,
    rows: u16,
    shell: Option<shells::Shell>,
    cwd: Option<String>,
    out: Arc<Output>,
) -> Result<u32, String> {
    let pair = native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(err)?;

    let shell = shell.unwrap_or_else(shells::fallback);
    let mut cmd = CommandBuilder::new(&shell.program);
    cmd.args(&shell.args);

    // En WSL la ruta guardada de la sesión anterior puede ser de Linux (/home/…):
    // esa no existe en Windows, se le pasa a wsl.exe con --cd.
    let (cwd, linux_cwd) = match cwd.filter(|d| !d.trim().is_empty()) {
        Some(d) if shell.kind == "wsl" && d.starts_with('/') => (None, Some(d)),
        other => (other, None),
    };
    let cwd = cwd.filter(|d| std::path::Path::new(d).is_dir());
    match &cwd {
        Some(dir) => cmd.cwd(dir),
        None => {
            if let Some(home) = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME")) {
                cmd.cwd(home);
            }
            // En WSL, sin directorio explícito, empezar en el home de Linux.
            if shell.kind == "wsl" {
                cmd.args(["--cd", linux_cwd.as_deref().unwrap_or("~")]);
            }
        }
    }
    // Variables heredadas de quien lanzó Brisa (otra terminal, Claude Code…) que
    // apagarían los colores o confundirían a las apps de la sesión.
    for (key, _) in std::env::vars_os() {
        let k = key.to_string_lossy().to_ascii_uppercase();
        if k == "NO_COLOR"
            || k == "CLAUDECODE"
            || k.starts_with("CLAUDE_CODE_")
            || k == "CLAUDE_PID"
            || k.starts_with("WARP_")
        {
            cmd.env_remove(&key);
        }
    }
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");
    cmd.env("TERM_PROGRAM", "Brisa");
    for (k, v) in &shell.env {
        cmd.env(k, v);
    }
    shell_integration(&mut cmd, &shell.kind);

    let mut child = pair.slave.spawn_command(cmd).map_err(err)?;
    drop(pair.slave);

    let killer = child.clone_killer();
    let pid = child.process_id();
    let job = pid.and_then(procs::Job::for_process).map(Arc::new);
    let mut reader = pair.master.try_clone_reader().map_err(err)?;
    let writer = pair.master.take_writer().map_err(err)?;

    let id = state.next_id.fetch_add(1, Ordering::SeqCst) + 1;
    state
        .map
        .lock()
        .map_err(err)?
        .insert(id, Session { master: pair.master, writer, killer, pid, job });

    // Hilo lector: PTY -> frontend.
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let reader_out = out.clone();
    let sessions = state.clone();
    thread::spawn(move || {
        let mut buf = vec![0u8; 64 * 1024];
        let mut pending = Vec::new();
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    pending.extend_from_slice(&buf[..n]);
                    let mut text = drain_utf8(&mut pending);
                    let reply = reader_out.answer_startup_queries(&mut text);
                    if !reply.is_empty() {
                        let _ = write_to(&sessions, id, &reply);
                    }
                    if !text.is_empty() && !reader_out.send(PtyEvent::Output(text)) {
                        break;
                    }
                }
            }
        }
        let _ = done_tx.send(());
    });

    // Hilo vigilante: cuando el proceso termina, cierra el PTY, espera a que se
    // vacíe la salida pendiente y avisa al frontend.
    let sessions = state.clone();
    thread::spawn(move || {
        let code = child.wait().ok().map(|s| s.exit_code());
        drop(sessions.take(id)); // cerrar el PTY fuera del lock
        let _ = done_rx.recv_timeout(Duration::from_secs(2));
        out.send(PtyEvent::Exit(code));
    });

    Ok(id)
}

fn write_to(sessions: &Sessions, id: u32, data: &[u8]) -> Result<(), String> {
    let mut map = sessions.map.lock().map_err(err)?;
    if let Some(s) = map.get_mut(&id) {
        s.writer.write_all(data).map_err(err)?;
        s.writer.flush().map_err(err)?;
    }
    Ok(())
}

#[tauri::command]
fn pty_write(state: State<'_, Arc<Sessions>>, id: u32, data: String) -> Result<(), String> {
    write_to(&state, id, data.as_bytes())
}

#[tauri::command]
fn pty_resize(state: State<'_, Arc<Sessions>>, id: u32, cols: u16, rows: u16) -> Result<(), String> {
    let map = state.map.lock().map_err(err)?;
    if let Some(s) = map.get(&id) {
        s.master
            .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
            .map_err(err)?;
    }
    Ok(())
}

fn kill(sessions: &Sessions, id: u32) {
    if let Ok(mut map) = sessions.map.lock() {
        if let Some(s) = map.get_mut(&id) {
            let _ = s.killer.kill();
        }
    }
}

#[tauri::command]
fn pty_kill(state: State<'_, Arc<Sessions>>, id: u32) {
    kill(&state, id);
}

#[derive(Serialize)]
struct Busy {
    id: u32,
    processes: Vec<String>,
}

/// Pestañas (de las pedidas) con programas en marcha dentro de su shell, y cuáles.
#[tauri::command]
async fn pty_busy(state: State<'_, Arc<Sessions>>, ids: Vec<u32>) -> Result<Vec<Busy>, String> {
    // Se copia lo necesario para no bloquear las demás pestañas mientras se
    // recorren los procesos.
    let shells: Vec<_> = {
        let map = state.map.lock().map_err(err)?;
        ids.iter().filter_map(|id| Some((*id, map.get(id)?.pid?, map.get(id)?.job.clone()))).collect()
    };
    tauri::async_runtime::spawn_blocking(move || {
        shells
            .into_iter()
            .filter_map(|(id, pid, job)| {
                let processes = procs::running_children(pid, job.as_deref());
                (!processes.is_empty()).then_some(Busy { id, processes })
            })
            .collect()
    })
    .await
    .map_err(err)
}

/// Directorio pedido por línea de comandos: `brisa.exe --cwd "C:\ruta"` (menú contextual).
fn cli_cwd(mut args: impl Iterator<Item = String>) -> Option<String> {
    let mut found = None;
    while let Some(a) = args.next() {
        if a == "--cwd" {
            found = args.next();
            break;
        } else if !a.starts_with('-') {
            found = Some(a);
            break;
        }
    }
    // `"%V"` en la raíz de una unidad llega como `C:"` (la \ escapa la comilla).
    let mut dir = found?.trim().trim_matches('"').to_string();
    if dir.ends_with(':') {
        dir.push('\\');
    }
    std::path::Path::new(&dir).is_dir().then_some(dir)
}

struct InitialCwd(Mutex<Option<String>>);

/// Directorio con el que se abrió Brisa; solo lo usa la primera pestaña.
#[tauri::command]
fn take_initial_cwd(state: State<'_, InitialCwd>) -> Option<String> {
    state.0.lock().ok()?.take()
}

/// Palabras de estilo que Windows añade al nombre de cada archivo de fuente
/// ("Consolas Bold (TrueType)") y que no forman parte de la familia.
const FONT_STYLES: &[&str] = &[
    "regular", "bold", "italic", "oblique", "light", "semilight", "semibold", "demibold",
    "extrabold", "extralight", "ultralight", "ultrabold", "black", "heavy", "medium", "thin",
    "condensed", "semicondensed", "narrow", "book", "retina",
];

fn font_families(raw: &str) -> Vec<String> {
    let base = raw.split(" (").next().unwrap_or(raw);
    base.split(" & ")
        .filter_map(|part| {
            let mut words: Vec<&str> = part.split_whitespace().collect();
            while words.len() > 1
                && FONT_STYLES.contains(&words[words.len() - 1].to_ascii_lowercase().as_str())
            {
                words.pop();
            }
            (!words.is_empty() && !words[0].starts_with('@')).then(|| words.join(" "))
        })
        .collect()
}

/// Familias de fuentes instaladas (sistema + usuario). El frontend filtra las monoespaciadas.
#[tauri::command]
fn list_system_fonts() -> Vec<String> {
    let mut set = std::collections::BTreeSet::new();
    #[cfg(windows)]
    {
        use winreg::{enums::*, RegKey};
        const PATH: &str = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts";
        for root in [HKEY_LOCAL_MACHINE, HKEY_CURRENT_USER] {
            if let Ok(key) = RegKey::predef(root).open_subkey(PATH) {
                for (name, _) in key.enum_values().flatten() {
                    set.extend(font_families(&name));
                }
            }
        }
    }
    set.into_iter().collect()
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    startup::mark("Rust: main()");
    let sessions = Arc::new(Sessions::default());
    let initial_cwd = cli_cwd(std::env::args().skip(1));

    let app = tauri::Builder::default()
        // Una sola instancia: abrir Brisa otra vez (p. ej. desde el menú contextual)
        // abre una pestaña nueva en la ventana existente.
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if let Some(w) = app.get_webview_window("main") {
                let _ = w.unminimize();
                let _ = w.set_focus();
            }
            if let Some(dir) = cli_cwd(argv.into_iter().skip(1)) {
                let _ = app.emit("brisa://open-dir", dir);
            }
        }))
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_opener::init())
        .manage(sessions.clone())
        .manage(InitialCwd(Mutex::new(initial_cwd.clone())))
        .manage(boot::Prespawn::default())
        .on_page_load(|_, payload| {
            use tauri::webview::PageLoadEvent;
            startup::mark(match payload.event() {
                PageLoadEvent::Started => "WebView: carga de la página iniciada",
                PageLoadEvent::Finished => "WebView: página cargada",
            });
        })
        .setup(|app| {
            startup::mark("Tauri: setup");
            let token = mcp::load_or_create_token(app.handle());
            let server = Arc::new(mcp::Mcp::new(token));
            app.manage(server.clone());
            mcp::start(app.handle().clone(), server);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![pty_spawn, pty_write, pty_resize,
            pty_kill,
            pty_busy,
            list_system_fonts,
            take_initial_cwd,
            clipboard::clipboard_read,
            shells::list_shells,
            mcp::mcp_reply,
            mcp::mcp_info,
            mcp::mcp_set_enabled,
            startup::startup_report,
            boot::save_boot_hint
        ])
        .build(tauri::generate_context!())
        .expect("no se pudo iniciar Brisa");

    // Ya pasó el control de instancia única (si Brisa estaba abierta, este
    // proceso terminó dentro de `build`) y la ventana aún no existe: es el
    // momento de lanzar la shell de la pestaña activa.
    boot::start(app.handle(), sessions, initial_cwd);

    app.run(|app, event| {
        if let RunEvent::Exit = event {
            // No dejar shells huérfanos al cerrar la ventana.
            let state = app.state::<Arc<Sessions>>();
            if let Ok(mut map) = state.map.lock() {
                for (_, mut s) in map.drain() {
                    let _ = s.killer.kill();
                }
            };
        }
    });
}

#[cfg(test)]
mod tests {
    use super::{ps_encode, Output};

    #[test]
    fn startup_queries_answered_once_while_buffered() {
        let out = Output::buffer();
        let mut text = "\x1b[1t\x1b[6n\x1b[c\x1b[?1004h".to_string();
        assert_eq!(out.answer_startup_queries(&mut text), b"\x1b[1;1R\x1b[?1;2c");
        assert_eq!(text, "\x1b[1t\x1b[?1004h");
        // Una segunda pregunta ya es de la app y la responde xterm.
        let mut again = "\x1b[6n".to_string();
        assert!(out.answer_startup_queries(&mut again).is_empty());
        assert_eq!(again, "\x1b[6n");
    }

    #[test]
    fn encoded_command() {
        // [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes("dir"))
        assert_eq!(ps_encode("dir"), "ZABpAHIA");
        assert_eq!(ps_encode("ab"), "YQBiAA==");
        assert_eq!(ps_encode("abc"), "YQBiAGMA");
    }
}
