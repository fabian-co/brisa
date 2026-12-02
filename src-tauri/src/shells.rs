//! Detección de las shells instaladas en el equipo.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Shell {
    pub id: String,
    pub name: String,
    pub program: String,
    pub args: Vec<String>,
    /// Variables de entorno propias de esta shell.
    #[serde(default)]
    pub env: Vec<(String, String)>,
    /// powershell | pwsh | cmd | git | msys2 | wsl | nu | sh
    pub kind: String,
}

fn shell(id: &str, name: &str, program: impl Into<PathBuf>, args: &[&str], kind: &str) -> Shell {
    Shell {
        id: id.into(),
        name: name.into(),
        program: program.into().to_string_lossy().into_owned(),
        args: args.iter().map(|a| a.to_string()).collect(),
        env: Vec::new(),
        kind: kind.into(),
    }
}

fn in_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|p| p.is_file())
}

fn first_existing(candidates: impl IntoIterator<Item = PathBuf>) -> Option<PathBuf> {
    candidates.into_iter().find(|p| p.is_file())
}

fn env_dir(name: &str, fallback: &str) -> PathBuf {
    std::env::var_os(name).map(PathBuf::from).unwrap_or_else(|| PathBuf::from(fallback))
}

/// Shell por defecto si el frontend no indica ninguna.
pub fn fallback() -> Shell {
    if cfg!(windows) {
        shell("powershell", "Windows PowerShell", "powershell.exe", &["-NoLogo"], "powershell")
    } else {
        let sh = std::env::var("SHELL").unwrap_or_else(|_| "/bin/bash".into());
        shell("sh", "Shell", sh, &["-l"], "sh")
    }
}

#[tauri::command]
pub fn list_shells() -> Vec<Shell> {
    #[cfg(not(windows))]
    {
        vec![fallback()]
    }

    #[cfg(windows)]
    {
        let mut out = Vec::new();
        let sys = env_dir("SystemRoot", r"C:\Windows").join("System32");
        let pf = env_dir("ProgramFiles", r"C:\Program Files");
        let pf86 = env_dir("ProgramFiles(x86)", r"C:\Program Files (x86)");
        let local = env_dir("LOCALAPPDATA", r"C:\Users\Default\AppData\Local");

        out.push(shell(
            "powershell",
            "Windows PowerShell",
            sys.join(r"WindowsPowerShell\v1.0\powershell.exe"),
            &["-NoLogo"],
            "powershell",
        ));

        if let Some(p) = in_path("pwsh.exe").or_else(|| {
            first_existing([pf.join(r"PowerShell\7\pwsh.exe"), pf.join(r"PowerShell\7-preview\pwsh.exe")])
        }) {
            out.push(shell("pwsh", "PowerShell 7", p, &["-NoLogo"], "pwsh"));
        }

        out.push(shell("cmd", "Símbolo del sistema", sys.join("cmd.exe"), &[], "cmd"));

        let git_from_path = in_path("git.exe")
            .and_then(|g| g.parent()?.parent().map(|root| root.join(r"bin\bash.exe")));
        if let Some(p) = first_existing(
            [
                pf.join(r"Git\bin\bash.exe"),
                pf86.join(r"Git\bin\bash.exe"),
                local.join(r"Programs\Git\bin\bash.exe"),
            ]
            .into_iter()
            .chain(git_from_path),
        ) {
            let mut s = shell("git", "Git Bash", p, &["--login", "-i"], "git");
            s.env.push(("CHERE_INVOKING".into(), "1".into())); // respetar el directorio de inicio
            out.push(s);
        }

        if let Some(p) = first_existing([PathBuf::from(r"C:\msys64\usr\bin\bash.exe")]) {
            let mut s = shell("msys2", "MSYS2", p, &["--login", "-i"], "msys2");
            s.env.push(("CHERE_INVOKING".into(), "1".into()));
            out.push(s);
        }

        if let Some(p) = in_path("nu.exe") {
            out.push(shell("nu", "Nushell", p, &[], "nu"));
        }

        // Distribuciones de WSL (leídas del registro: no hace falta arrancar wsl.exe).
        let wsl = sys.join("wsl.exe");
        if wsl.is_file() {
            use winreg::{enums::HKEY_CURRENT_USER, RegKey};
            if let Ok(lxss) =
                RegKey::predef(HKEY_CURRENT_USER).open_subkey(r"Software\Microsoft\Windows\CurrentVersion\Lxss")
            {
                for key in lxss.enum_keys().flatten() {
                    let Ok(sub) = lxss.open_subkey(&key) else { continue };
                    let Ok(name) = sub.get_value::<String, _>("DistributionName") else { continue };
                    if name.starts_with("docker-desktop") {
                        continue;
                    }
                    out.push(shell(
                        &format!("wsl:{name}"),
                        &format!("{name} (WSL)"),
                        &wsl,
                        &["-d", &name],
                        "wsl",
                    ));
                }
            }
        }

        out
    }
}
