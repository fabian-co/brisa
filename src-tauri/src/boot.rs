//! Arranque rápido: la shell de la pestaña activa se lanza desde Rust mientras
//! WebView2 crea la ventana (~0,5 s), en lugar de esperar a que cargue la página.
//!
//! El frontend guarda en `boot.json` qué pestaña quedará activa en el próximo
//! arranque (shell, carpeta y tamaño). Al iniciar, Rust lanza esa shell con la
//! salida en un búfer; cuando la página pide la shell de esa pestaña con
//! `adopt`, se la queda si coinciden shell y carpeta. Si no coinciden o nadie la
//! pide, se cierra y todo funciona como antes.

use crate::{kill, shells, spawn_session, startup, Output, PtyEvent, Sessions};
use portable_pty::PtySize;
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
    time::Duration,
};
use tauri::{ipc::Channel, AppHandle, Manager};

/// Si en este tiempo ninguna pestaña adopta la shell prelanzada, se cierra.
const UNCLAIMED_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct BootHint {
    /// Shell y carpeta de la pestaña que quedará activa al restaurar la sesión
    /// (sin `shell`, el arranque abre una pestaña nueva con `default_shell`).
    shell: Option<String>,
    cwd: Option<String>,
    default_shell: Option<String>,
    cols: u16,
    rows: u16,
}

struct Pre {
    id: u32,
    shell_id: String,
    cwd: Option<String>,
    cols: u16,
    rows: u16,
    out: Arc<Output>,
}

/// La shell prelanzada (o el hilo que la está lanzando).
#[derive(Clone, Default)]
pub struct Prespawn(Arc<Mutex<Option<JoinHandle<Option<Pre>>>>>);

impl Prespawn {
    fn take(&self) -> Option<Pre> {
        let handle = self.0.lock().ok()?.take()?;
        handle.join().ok().flatten()
    }

    /// Entrega la shell prelanzada a la pestaña si es la que pide (misma shell y
    /// carpeta) y devuelve su id. Si no coincide, la cierra. Solo funciona una vez.
    pub fn adopt(
        &self,
        sessions: &Sessions,
        shell_id: Option<&str>,
        cwd: Option<&str>,
        cols: u16,
        rows: u16,
        channel: Channel<PtyEvent>,
    ) -> Option<u32> {
        let pre = self.take()?;
        if shell_id != Some(pre.shell_id.as_str()) || same_dir(cwd) != same_dir(pre.cwd.as_deref()) {
            kill(sessions, pre.id);
            startup::mark("Rust: shell prelanzada descartada (otra shell o carpeta)");
            return None;
        }
        if (cols, rows) != (pre.cols, pre.rows) {
            if let Some(s) = sessions.map.lock().ok()?.get(&pre.id) {
                let _ = s.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 });
            }
        }
        pre.out.attach(channel);
        startup::mark("Rust: shell prelanzada adoptada");
        Some(pre.id)
    }
}

/// Forma comparable de una carpeta: sin espacios ni barra final y sin distinguir mayúsculas.
fn same_dir(dir: Option<&str>) -> Option<String> {
    let d = dir?.trim().trim_end_matches(['\\', '/']).to_lowercase();
    (!d.is_empty()).then_some(d)
}

fn hint_path(app: &AppHandle) -> Option<PathBuf> {
    Some(app.path().app_config_dir().ok()?.join("boot.json"))
}

/// Lanza en segundo plano la shell que tendrá la pestaña activa. Se llama cuando
/// ya pasó el control de instancia única (una segunda Brisa termina antes) y
/// antes de crear la ventana.
pub fn start(app: &AppHandle, sessions: Arc<Sessions>, cli_cwd: Option<String>) {
    let Some(path) = hint_path(app) else { return };
    let prespawn = app.state::<Prespawn>().inner().clone();
    let spawner_sessions = sessions.clone();
    let handle = thread::spawn(move || {
        let text = std::fs::read_to_string(path).ok()?;
        let hint: BootHint = serde_json::from_str(text.trim_start_matches('\u{feff}')).ok()?;
        if hint.cols == 0 || hint.rows == 0 {
            return None;
        }
        // Igual que resolveShell en el frontend: si ya no existe, la primera.
        let shells = shells::list_shells();
        let find = |id: Option<&str>| {
            id.and_then(|id| shells.iter().find(|s| s.id == id)).or(shells.first()).cloned()
        };
        // Abierta en una carpeta (menú contextual): la pestaña activa es una nueva ahí.
        let (shell, cwd) = match (cli_cwd, hint.shell.as_deref()) {
            (Some(dir), _) => (find(hint.default_shell.as_deref())?, Some(dir)),
            (None, Some(id)) => (find(Some(id))?, hint.cwd),
            (None, None) => (find(hint.default_shell.as_deref())?, None),
        };
        let shell_id = shell.id.clone();
        let out = Output::buffer();
        let id = spawn_session(&spawner_sessions, hint.cols, hint.rows, Some(shell), cwd.clone(), out.clone()).ok()?;
        startup::mark("Rust: shell prelanzada");
        Some(Pre { id, shell_id, cwd, cols: hint.cols, rows: hint.rows, out })
    });
    if let Ok(mut slot) = prespawn.0.lock() {
        *slot = Some(handle);
    }

    thread::spawn(move || {
        thread::sleep(UNCLAIMED_TIMEOUT);
        if let Some(pre) = prespawn.take() {
            kill(&sessions, pre.id);
        }
    });
}

/// Guarda qué pestaña quedará activa en el próximo arranque.
#[tauri::command]
pub async fn save_boot_hint(app: AppHandle, hint: BootHint) {
    let Some(path) = hint_path(&app) else { return };
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(json) = serde_json::to_vec(&hint) {
        let _ = std::fs::write(path, json);
    }
}
