use std::path::{Path, PathBuf};

/// Copia el ConPTY moderno (conpty.dll + OpenConsole.exe) junto al ejecutable
/// para que `tauri dev` lo use igual que la versión instalada.
fn copy_conpty() {
    println!("cargo:rerun-if-changed=conpty");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() != Ok("windows") {
        return;
    }
    // OUT_DIR = target/<perfil>/build/brisa-xxxx/out
    let out = PathBuf::from(std::env::var("OUT_DIR").unwrap());
    let Some(profile_dir) = out.ancestors().nth(3) else { return };
    for name in ["conpty.dll", "OpenConsole.exe"] {
        let src = Path::new("conpty").join(name);
        let dst = profile_dir.join(name);
        // Si brisa.exe está abierto, el archivo puede estar en uso: no es fatal.
        if let Err(e) = std::fs::copy(&src, &dst) {
            if !dst.exists() {
                println!("cargo:warning=no se pudo copiar {name}: {e}");
            }
        }
    }
}

fn main() {
    copy_conpty();
    tauri_build::build()
}
