//! Medición del arranque: cuánto tarda cada fase desde que Windows crea el
//! proceso hasta que la pestaña activa muestra su prompt.
//!
//! El backend anota sus propias fases (`mark`) y el frontend envía las suyas
//! al terminar (`startup_report`). Todas son milisegundos de época Unix, así
//! que se pueden ordenar juntas. El informe se guarda en
//! `%APPDATA%\dev.brisa.terminal\startup.log` (el último arranque) y una línea
//! por arranque en `startup-history.log`, para comparar antes/después.

use std::{
    fmt::Write as _,
    io::Write as _,
    sync::Mutex,
    time::{SystemTime, UNIX_EPOCH},
};
use tauri::{AppHandle, Manager};

static MARKS: Mutex<Vec<(String, f64)>> = Mutex::new(Vec::new());

fn now_ms() -> f64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs_f64() * 1000.0).unwrap_or(0.0)
}

/// Momento en que Windows creó el proceso (incluye la carga de brisa.exe y sus DLL).
#[cfg(windows)]
fn process_created_ms() -> Option<f64> {
    use windows_sys::Win32::{Foundation::FILETIME, System::Threading::{GetCurrentProcess, GetProcessTimes}};
    let zero = FILETIME { dwLowDateTime: 0, dwHighDateTime: 0 };
    let (mut created, mut exit, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: GetCurrentProcess devuelve un pseudo-handle siempre válido y los
    // cuatro punteros apuntan a FILETIME locales.
    let ok = unsafe { GetProcessTimes(GetCurrentProcess(), &mut created, &mut exit, &mut kernel, &mut user) };
    if ok == 0 {
        return None;
    }
    // FILETIME: intervalos de 100 ns desde 1601-01-01.
    let ticks = (created.dwHighDateTime as u64) << 32 | created.dwLowDateTime as u64;
    Some((ticks as f64 - 116_444_736_000_000_000.0) / 10_000.0)
}

#[cfg(not(windows))]
fn process_created_ms() -> Option<f64> {
    None
}

pub fn mark(name: &str) {
    if let Ok(mut m) = MARKS.lock() {
        m.push((name.to_string(), now_ms()));
    }
}

/// Recibe las fases del frontend, escribe el informe y lo devuelve como texto.
#[tauri::command]
pub async fn startup_report(app: AppHandle, marks: Vec<(String, f64)>, ready: Option<f64>) -> String {
    let mut all = MARKS.lock().map(|m| m.clone()).unwrap_or_default();
    all.extend(marks);
    all.sort_by(|a, b| a.1.total_cmp(&b.1));

    let origin = process_created_ms()
        .filter(|t| all.first().is_none_or(|first| *t <= first.1))
        .unwrap_or_else(|| all.first().map_or(0.0, |m| m.1));

    let version = app.package_info().version.to_string();
    let total = ready.map(|r| r - origin);
    let mut text = format!("Brisa {version} · arranque");
    if let Some(t) = total {
        let _ = write!(text, " · lista en {t:.0} ms");
    }
    text.push_str("\n\n      ms    +Δ ms  fase\n");
    let _ = writeln!(text, "{:>8.0} {:>8}  proceso creado por Windows", 0.0, "");
    let mut prev = origin;
    for (name, t) in &all {
        let _ = writeln!(text, "{:>8.0} {:>+8.0}  {name}", t - origin, t - prev);
        prev = *t;
    }

    if let Ok(dir) = app.path().app_config_dir() {
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(dir.join("startup.log"), &text);
        let summary: Vec<String> = all
            .iter()
            .filter(|(n, _)| !n.starts_with("tab ") || n.starts_with("tab 1 "))
            .map(|(n, t)| format!("{n}={:.0}", t - origin))
            .collect();
        let line = format!(
            "{} v{version} lista={} | {}\n",
            origin as u64 / 1000,
            total.map_or("?".into(), |t| format!("{t:.0}ms")),
            summary.join(" · ")
        );
        if let Ok(mut f) =
            std::fs::OpenOptions::new().create(true).append(true).open(dir.join("startup-history.log"))
        {
            let _ = f.write_all(line.as_bytes());
        }
    }
    text
}
